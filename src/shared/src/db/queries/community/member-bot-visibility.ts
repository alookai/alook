import { aliasedTable, and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import {
  canSeePrivateChannel,
  reachIsParticipantSet,
  visibilityIsDmParticipant,
  visibilityIsGroupMember,
} from "../../../lib/community-roles";
import {
  isChannelPermissionOverrideRelation,
  resolveChannelPermission,
} from "../../../lib/community-capabilities";
import { jsonTextSet } from "../json-set";
import { resolveChannelAccessContext } from "./channel";
import { channelPermissionOverrideSql } from "./channel-posters";
import { isThreadParticipant } from "./thread";

export async function setHideMyBots(
  db: Database,
  input: { serverId: string; userId: string; hide: boolean },
): Promise<{ hideMyBots: boolean } | null> {
  const updated = await db
    .update(communityServerMember)
    .set({ hideMyBots: input.hide })
    .where(
      and(
        eq(communityServerMember.serverId, input.serverId),
        eq(communityServerMember.userId, input.userId),
      ),
    )
    .returning({ id: communityServerMember.id });
  if (updated.length === 0) return null;
  return { hideMyBots: input.hide };
}

export async function listVisibleServerIdsForBot(
  db: Database,
  botId: string,
): Promise<string[]> {
  const botMember = alias(communityServerMember, "vis_bot_member");
  const ownerMember = alias(communityServerMember, "vis_owner_member");
  const rows = await db
    .select({ serverId: botMember.serverId })
    .from(user)
    .innerJoin(botMember, eq(botMember.userId, user.id))
    .innerJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, botMember.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(
      and(
        eq(user.id, botId),
        eq(user.isBot, true),
        isNull(user.deletedAt),
        eq(ownerMember.hideMyBots, false),
      ),
    );
  return rows.map((row) => row.serverId);
}

export async function getVisibleBotCoMemberUserIds(
  db: Database,
  botId: string,
  preloadedVisibleServerIds?: readonly string[],
): Promise<string[]> {
  const visibleServerIds = preloadedVisibleServerIds
    ? [...preloadedVisibleServerIds]
    : await listVisibleServerIdsForBot(db, botId);
  if (visibleServerIds.length === 0) return [];
  const rows = await db
    .selectDistinct({ userId: communityServerMember.userId })
    .from(communityServerMember)
    .where(
      and(
        inArray(communityServerMember.serverId, jsonTextSet(db, visibleServerIds)),
        ne(communityServerMember.userId, botId),
      ),
    );
  return rows.map((row) => row.userId);
}

/**
 * Single-pass co-member visibility split for a bot across all its servers:
 * returns co-member user IDs who share at least one non-hidden (`hide_my_bots = 0`)
 * server with `botId` vs co-members who only share hidden servers.
 */
export async function getBotCoMemberAudienceSplit(
  db: Database,
  botId: string,
): Promise<{ visibleCoMembers: string[]; hiddenOnlyCoMembers: string[] }> {
  const botMember = alias(communityServerMember, "split_bot_member");
  const ownerMember = alias(communityServerMember, "split_owner_member");
  const rawRows = await db
    .select({
      serverId: botMember.serverId,
      isBot: user.isBot,
      deletedAt: user.deletedAt,
      ownerHideMyBots: ownerMember.hideMyBots,
    })
    .from(botMember)
    .leftJoin(user, eq(user.id, botMember.userId))
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, botMember.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(eq(botMember.userId, botId));
  const serverRows = rawRows.filter((row) => row.isBot === true && row.deletedAt === null);
  if (serverRows.length === 0) {
    return { visibleCoMembers: [], hiddenOnlyCoMembers: [] };
  }
  const visibleServers = new Set(
    serverRows.filter((row) => row.ownerHideMyBots === false).map((row) => row.serverId),
  );
  const allServerIds = serverRows.map((row) => row.serverId);
  const memberRows = await db
    .select({
      serverId: communityServerMember.serverId,
      userId: communityServerMember.userId,
    })
    .from(communityServerMember)
    .where(
      and(
        inArray(communityServerMember.serverId, jsonTextSet(db, allServerIds)),
        ne(communityServerMember.userId, botId),
      ),
    );
  const visibleSet = new Set<string>();
  const allSet = new Set<string>();
  for (const row of memberRows) {
    allSet.add(row.userId);
    if (visibleServers.has(row.serverId)) visibleSet.add(row.userId);
  }
  const hiddenOnlyCoMembers = [...allSet].filter((id) => !visibleSet.has(id));
  return { visibleCoMembers: [...visibleSet], hiddenOnlyCoMembers };
}

export async function listOwnerBotsInPrivateChannel(
  db: Database,
  serverId: string,
  channelId: string,
  ownerUserId: string,
): Promise<Array<{ userId: string; name: string }>> {
  const rows = await db
    .select({
      userId: user.id,
      name: user.name,
    })
    .from(user)
    .crossJoin(communityChannelMember)
    .crossJoin(communityServerMember)
    .where(
      and(
        eq(user.ownerUserId, ownerUserId),
        eq(user.isBot, true),
        sql`+${user.deletedAt} IS NULL`,
        eq(communityChannelMember.channelId, channelId),
        eq(communityChannelMember.userId, user.id),
        eq(communityChannelMember.relation, "access"),
        eq(communityServerMember.serverId, serverId),
        eq(communityServerMember.userId, user.id),
      ),
    );
  return rows.sort((a, b) => a.userId.localeCompare(b.userId));
}

async function resolvePrivateChannelOwnerConstraints(
  db: Database,
  input: {
    serverId: string;
    channelId?: string | null;
    channelCreatorId?: string | null;
    candidateUserIds: readonly string[];
    plannedMemberUserIds?: readonly string[];
  },
) {
  const uniqueCandidates = [...new Set(input.candidateUserIds.filter((id) => id.length > 0))];
  if (uniqueCandidates.length === 0) return [];
  const botRows = (
    await db
      .select({ botId: user.id, isBot: user.isBot, ownerUserId: user.ownerUserId })
      .from(user)
      .where(and(inArray(user.id, jsonTextSet(db, uniqueCandidates)), isNull(user.deletedAt)))
  ).filter((row) => row.isBot === true);
  if (botRows.length === 0) return [];

  const ownerIds = [...new Set(botRows.map((r) => r.ownerUserId).filter((id): id is string => Boolean(id)))];
  if (ownerIds.length === 0) return [];

  const plannedSet = new Set(input.plannedMemberUserIds ?? []);
  const [ownerServerMembers, ownerChannelMembers] = await Promise.all([
    db
      .select({
        userId: communityServerMember.userId,
        allowBotInPrivateWithoutOwner: communityServerMember.allowBotInPrivateWithoutOwner,
        hideMyBots: communityServerMember.hideMyBots,
      })
      .from(communityServerMember)
      .where(
        and(
          eq(communityServerMember.serverId, input.serverId),
          inArray(communityServerMember.userId, jsonTextSet(db, ownerIds)),
        ),
      ),
    input.channelId
      ? db
          .select({ userId: communityChannelMember.userId })
          .from(communityChannelMember)
          .where(
            and(
              eq(communityChannelMember.channelId, input.channelId),
              eq(communityChannelMember.relation, "access"),
              inArray(communityChannelMember.userId, jsonTextSet(db, ownerIds)),
            ),
          )
      : Promise.resolve([]),
  ]);

  const ownerById = new Map(ownerServerMembers.map((r) => [r.userId, r]));
  const ownerInChannel = new Set(ownerChannelMembers.map((r) => r.userId));
  if (input.channelCreatorId) ownerInChannel.add(input.channelCreatorId);
  for (const plannedId of plannedSet) ownerInChannel.add(plannedId);

  return botRows.map((bot) => {
    const pref = bot.ownerUserId ? ownerById.get(bot.ownerUserId) : undefined;
    const ownerPresent = bot.ownerUserId ? ownerInChannel.has(bot.ownerUserId) : false;
    const hidden = !pref || pref.hideMyBots !== false;
    const unattendedBlocked = !pref || (!ownerPresent && !pref.allowBotInPrivateWithoutOwner);
    return { botId: bot.botId, hidden, unattendedBlocked };
  });
}

/**
 * Returns visible (non-hidden) bots blocked from being added to a private channel
 * because their owner is absent and `allow_bot_in_private_without_owner = 0`.
 * Hidden bots (`hide_my_bots = 1`) are NEVER returned here so adding/listing
 * exposes zero UI or 403 oracle; instead, their wake/delivery is silently gated.
 */
export async function findRestrictedBotsForPrivateChannelAdd(
  db: Database,
  input: {
    serverId: string;
    channelId?: string | null;
    channelCreatorId?: string | null;
    candidateUserIds: readonly string[];
    plannedMemberUserIds?: readonly string[];
  },
): Promise<Set<string>> {
  const rows = await resolvePrivateChannelOwnerConstraints(db, input);
  return new Set(rows.filter((r) => !r.hidden && r.unattendedBlocked).map((r) => r.botId));
}

/**
 * Returns bots in a private channel whose wake/delivery must be silently dropped
 * because their owner is not in the channel and `allow_bot_in_private_without_owner = 0`.
 */
export async function findUnattendedPrivateChannelBotIds(
  db: Database,
  input: {
    serverId: string;
    channelId: string;
    channelCreatorId?: string | null;
    botUserIds: readonly string[];
  },
): Promise<Set<string>> {
  const rows = await resolvePrivateChannelOwnerConstraints(db, {
    serverId: input.serverId,
    channelId: input.channelId,
    channelCreatorId: input.channelCreatorId,
    candidateUserIds: input.botUserIds,
  });
  return new Set(rows.filter((r) => r.unattendedBlocked).map((r) => r.botId));
}

export async function canBotReadWakeScope(
  db: Database,
  botUserId: string,
  scope: { channelId: string },
): Promise<boolean> {
  const ctx = await resolveChannelAccessContext(db, scope.channelId, botUserId);
  if (!ctx) return false;
  if (ctx.channel.type === "dm") {
    const readable = await listReadableDmMemberUserIds(db, scope.channelId, [botUserId]);
    return readable.has(botUserId);
  }

  const accessible = !ctx.isPrivate || canSeePrivateChannel({ isCreator: ctx.isCreator, isChannelMember: ctx.isChannelMember });
  if (!accessible) return false;
  if (ctx.isPrivate && ctx.channel.serverId) {
    const blocked = await findUnattendedPrivateChannelBotIds(db, {
      serverId: ctx.channel.serverId,
      channelId: ctx.anchor.id,
      channelCreatorId: ctx.anchor.creatorId,
      botUserIds: [botUserId],
    });
    if (blocked.has(botUserId)) return false;
  }

  if (reachIsParticipantSet(ctx.channel.type)) {
    return isThreadParticipant(db, scope.channelId, botUserId);
  }
  return true;
}

async function listReadableDmMemberUserIds(
  db: Database,
  channelId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const memberRows = await db
    .select({ userId: communityChannelMember.userId, deletedAt: user.deletedAt })
    .from(communityChannelMember)
    .innerJoin(user, eq(user.id, communityChannelMember.userId))
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.relation, "access"),
    ));
  if (memberRows.length < 2) return new Set();
  const candidateSet = new Set(userIds);
  const activeCandidates = memberRows
    .filter((member) => member.deletedAt === null && candidateSet.has(member.userId))
    .map((member) => member.userId);
  if (activeCandidates.length === 0) return new Set();
  const memberIds = memberRows.map((member) => member.userId);
  const blockRows = await db
    .select({
      requesterId: communityFriendship.requesterId,
      addresseeId: communityFriendship.addresseeId,
    })
    .from(communityFriendship)
    .where(and(
      eq(communityFriendship.status, "blocked"),
      inArray(communityFriendship.requesterId, jsonTextSet(db, memberIds)),
      inArray(communityFriendship.addresseeId, jsonTextSet(db, memberIds)),
    ));
  const blockedPairs = new Set(blockRows.map((row) => `${row.requesterId}\0${row.addresseeId}`));
  const isPairBlocked = (a: string, b: string) =>
    blockedPairs.has(`${a}\0${b}`) || blockedPairs.has(`${b}\0${a}`);
  return new Set(
    activeCandidates.filter((id) =>
      !memberIds.some((peerId) => peerId !== id && isPairBlocked(id, peerId)),
    ),
  );
}

async function listChannelMemberUserIdsByRelation(
  db: Database,
  channelId: string,
  relation: "access" | "notify",
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .innerJoin(user, eq(user.id, communityChannelMember.userId))
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.relation, relation),
      inArray(communityChannelMember.userId, jsonTextSet(db, userIds)),
      isNull(user.deletedAt),
    ));
  return new Set(rows.map((r) => r.userId));
}

export async function canBotsReadWakeScope(
  db: Database,
  botUserIds: readonly string[],
  scope: { channelId: string },
): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>();
  const uniqueIds = [...new Set(botUserIds.filter((id) => id.length > 0))];
  for (const id of uniqueIds) result.set(id, false);
  if (uniqueIds.length === 0) return result;
  if (uniqueIds.length === 1) {
    result.set(uniqueIds[0]!, await canBotReadWakeScope(db, uniqueIds[0]!, scope));
    return result;
  }

  const parent = aliasedTable(communityChannel, "wake_scope_parent");
  const anchorCategory = alias(communityCategory, "wake_scope_anchor_cat");
  const scopeRows = await db
    .select({
      id: communityChannel.id,
      type: communityChannel.type,
      serverId: communityChannel.serverId,
      parentChannelId: communityChannel.parentChannelId,
      creatorId: communityChannel.creatorId,
      postingPolicy: communityChannel.postingPolicy,
      botDefaultPermission: communityChannel.botDefaultPermission,
      parentId: parent.id,
      parentType: parent.type,
      parentCreatorId: parent.creatorId,
      parentPostingPolicy: parent.postingPolicy,
      parentBotDefaultPermission: parent.botDefaultPermission,
      anchorCategoryPrivate: anchorCategory.private,
    })
    .from(communityChannel)
    .leftJoin(parent, eq(parent.id, communityChannel.parentChannelId))
    .leftJoin(
      anchorCategory,
      eq(
        anchorCategory.id,
        sql`CASE WHEN ${communityChannel.parentChannelId} IS NOT NULL THEN ${parent.categoryId} ELSE ${communityChannel.categoryId} END`,
      ),
    )
    .where(eq(communityChannel.id, scope.channelId))
    .limit(1);
  const row = scopeRows[0];
  if (!row) return result;

  const needsNotify = reachIsParticipantSet(row.type);
  if (row.type === "work_thread") {
    if (row.creatorId && result.has(row.creatorId)) result.set(row.creatorId, true);
    const nonCreatorIds = uniqueIds.filter((id) => id !== row.creatorId);
    if (row.creatorId && nonCreatorIds.length > 0) {
      const rows = await db
        .select({ userId: user.id })
        .from(user)
        .innerJoin(
          communityBotBinding,
          and(eq(communityBotBinding.userId, user.id), eq(communityBotBinding.isActive, true)),
        )
        .innerJoin(
          communityChannelMember,
          and(
            eq(communityChannelMember.channelId, row.id),
            eq(communityChannelMember.userId, user.id),
            eq(communityChannelMember.relation, "access"),
          ),
        )
        .where(and(
          inArray(user.id, jsonTextSet(db, nonCreatorIds)),
          sql`+${user.ownerUserId} = ${row.creatorId}`,
          sql`+${user.isBot} = 1`,
          isNull(user.deletedAt),
        ));
      for (const r of rows) result.set(r.userId, true);
    }
    return result;
  }

  if (visibilityIsDmParticipant(row.type)) {
    for (const uid of await listReadableDmMemberUserIds(db, row.id, uniqueIds)) {
      result.set(uid, true);
    }
    return result;
  }

  if (visibilityIsGroupMember(row.type)) {
    for (const uid of await listChannelMemberUserIdsByRelation(db, row.id, "access", uniqueIds)) {
      result.set(uid, true);
    }
    return result;
  }

  if (row.serverId === null && row.parentChannelId !== null) {
    if (!row.parentId || row.parentType !== "group_dm") return result;
    const access = await listChannelMemberUserIdsByRelation(db, row.parentId, "access", uniqueIds);
    const allowed = needsNotify
      ? await listChannelMemberUserIdsByRelation(db, row.id, "notify", [...access])
      : access;
    for (const uid of allowed) result.set(uid, true);
    return result;
  }

  if (row.serverId === null) return result;
  const isChild = row.parentChannelId !== null;
  const anchorId = isChild ? row.parentId : row.id;
  if (!anchorId) return result;
  const anchorCreatorId = isChild ? row.parentCreatorId : row.creatorId;
  const anchorPolicy = {
    postingPolicy: isChild ? row.parentPostingPolicy : row.postingPolicy,
    botDefaultPermission: isChild ? row.parentBotDefaultPermission : row.botDefaultPermission,
  };
  const isPrivate = Boolean(row.anchorCategoryPrivate);

  const serverMember = alias(communityServerMember, "wake_scope_sm");
  const botOwnerMember = alias(communityServerMember, "wake_scope_owner_sm");
  const selfAccess = alias(communityChannelMember, "wake_scope_access");
  const selfNotify = alias(communityChannelMember, "wake_scope_notify");

  const memberQuery = db
    .select({
      userId: user.id,
      isBot: user.isBot,
      serverMemberId: serverMember.id,
      serverMemberRole: serverMember.role,
      botOwnerHideMyBots: botOwnerMember.hideMyBots,
      selfAccessId: selfAccess.id,
      selfNotifyId: needsNotify ? selfNotify.id : sql<string | null>`NULL`,
      selfPermRelation: channelPermissionOverrideSql(anchorId, user.id),
    })
    .from(user)
    .leftJoin(serverMember, and(eq(serverMember.serverId, row.serverId), eq(serverMember.userId, user.id)))
    .leftJoin(botOwnerMember, and(eq(botOwnerMember.serverId, row.serverId), eq(botOwnerMember.userId, user.ownerUserId)))
    .leftJoin(selfAccess, and(eq(selfAccess.channelId, anchorId), eq(selfAccess.userId, user.id), eq(selfAccess.relation, "access")));
  const memberRows = await (needsNotify
    ? memberQuery.leftJoin(selfNotify, and(eq(selfNotify.channelId, row.id), eq(selfNotify.userId, user.id), eq(selfNotify.relation, "notify")))
    : memberQuery
  ).where(and(inArray(user.id, jsonTextSet(db, uniqueIds)), isNull(user.deletedAt)));

  const candidates: string[] = [];
  for (const r of memberRows) {
    if (r.serverMemberId === null) continue;
    const permOverride = isChannelPermissionOverrideRelation(r.selfPermRelation) ? r.selfPermRelation : null;
    const permission = resolveChannelPermission(
      anchorPolicy,
      { userId: r.userId, role: r.serverMemberRole, isBot: Boolean(r.isBot) && r.botOwnerHideMyBots === false },
      permOverride,
    );
    if (permission === "none") continue;
    if (isPrivate && !canSeePrivateChannel({ isCreator: anchorCreatorId === r.userId, isChannelMember: r.selfAccessId !== null })) {
      continue;
    }
    if (needsNotify && r.selfNotifyId === null) continue;
    candidates.push(r.userId);
  }

  const blocked = isPrivate && candidates.length > 0
    ? await findUnattendedPrivateChannelBotIds(db, {
        serverId: row.serverId,
        channelId: anchorId,
        channelCreatorId: anchorCreatorId,
        botUserIds: candidates,
      })
    : null;
  for (const uid of candidates) {
    if (!blocked?.has(uid)) result.set(uid, true);
  }
  return result;
}
