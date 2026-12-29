import { and, eq, exists, inArray, isNotNull, isNull, ne, or, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  accountChannelCursor,
  communityBotChannelFollow,
  communityBotTaskEvent,
  communityChannel,
  communityChannelMember,
  communityChannelPin,
  communityFriendship,
  communityMessageMark,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { reachIsParticipantSet } from "../../../lib/community-roles";
import { normalizeAccessMode, type AccessMode } from "../../../lib/community-capabilities";
import { mapWithConcurrency } from "../../../lib/concurrency";
import { runBatch } from "../../batch";
import { inJsonTextSetSql, jsonTextSet } from "../json-set";
import { resolveAndAuthorize } from "../../../community/kernel/authorize";
import { CHANNEL_COLUMNS, channelReadableSql } from "./channel";
import {
  cleanupDroppedNonePermissionState,
  emptyDroppedPermissionResult,
  type RemovedBotFollowRow,
  type RemovedMessageMarkRow,
} from "./channel-permission-cleanup";
import { createFlatChannelReadablePlan } from "./channel-readable-sql";
import { isThreadParticipant } from "./thread";

const mapBotPreferenceRow = (row: {
  botId: string;
  hideMyBots: boolean;
  allowBotInPrivateWithoutOwner: boolean;
  botAccessMode?: string | null;
}) => ({
  botId: row.botId,
  hideMyBots: Boolean(row.hideMyBots),
  allowBotInPrivateWithoutOwner: Boolean(row.allowBotInPrivateWithoutOwner),
  botAccessMode: normalizeAccessMode(row.botAccessMode),
});

export async function setServerBotPreferences(
  db: Database,
  input: {
    serverId: string;
    userId: string;
    botId?: string;
    hideMyBots?: boolean;
    allowBotInPrivateWithoutOwner?: boolean;
    botAccessMode?: AccessMode;
  },
): Promise<{
  hideMyBots: boolean;
  allowBotInPrivateWithoutOwner: boolean;
  botAccessMode: AccessMode;
  botPreferences: Array<{
    botId: string;
    hideMyBots: boolean;
    allowBotInPrivateWithoutOwner: boolean;
    botAccessMode: AccessMode;
  }>;
} | null> {
  const patch: {
    hideMyBots?: boolean;
    allowBotInPrivateWithoutOwner?: boolean;
    botAccessMode?: AccessMode;
  } = {};
  if (input.hideMyBots !== undefined) patch.hideMyBots = input.hideMyBots;
  if (input.allowBotInPrivateWithoutOwner !== undefined) {
    patch.allowBotInPrivateWithoutOwner = input.allowBotInPrivateWithoutOwner;
  }
  if (input.botAccessMode !== undefined) patch.botAccessMode = input.botAccessMode;
  if (Object.keys(patch).length === 0) return null;

  const ownerWhere = and(
    eq(communityServerMember.serverId, input.serverId),
    eq(communityServerMember.userId, input.userId),
  );
  const ownerCheck = exists(db.select({ id: communityServerMember.id }).from(communityServerMember).where(ownerWhere));
  const ownedBotWhere = and(
    eq(user.ownerUserId, input.userId),
    sql`+${user.isBot} = 1`,
    sql`+${user.deletedAt} IS NULL`,
  );
  const flagCols = {
    hideMyBots: communityServerMember.hideMyBots,
    allowBotInPrivateWithoutOwner: communityServerMember.allowBotInPrivateWithoutOwner,
    botAccessMode: communityServerMember.botAccessMode,
  };

  if (input.botId) {
    const ownedBotCheck = exists(db.select({ id: user.id }).from(user).where(and(eq(user.id, input.botId), ownedBotWhere)));
    const [updatedBot, ownerRows, botRows] = await runBatch(db, [
      db
        .update(communityServerMember)
        .set(patch)
        .where(and(eq(communityServerMember.serverId, input.serverId), eq(communityServerMember.userId, input.botId), ownerCheck, ownedBotCheck))
        .returning({ botId: communityServerMember.userId }),
      db.select(flagCols).from(communityServerMember).where(ownerWhere),
      db
        .select({ botId: user.id, ...flagCols })
        .from(user)
        .innerJoin(
          communityServerMember,
          and(eq(communityServerMember.serverId, input.serverId), eq(communityServerMember.userId, user.id)),
        )
        .where(ownedBotWhere),
    ]);
    const ownerRow = ownerRows[0];
    if (updatedBot.length === 0 || !ownerRow) return null;
    return {
      hideMyBots: Boolean(ownerRow.hideMyBots),
      allowBotInPrivateWithoutOwner: Boolean(ownerRow.allowBotInPrivateWithoutOwner),
      botAccessMode: normalizeAccessMode(ownerRow.botAccessMode),
      botPreferences: botRows.map(mapBotPreferenceRow),
    };
  }

  const ownedBotIds = db.select({ id: user.id }).from(user).where(ownedBotWhere);
  const [ownerUpdated, botUpdated] = await runBatch(db, [
    db.update(communityServerMember).set(patch).where(ownerWhere).returning(flagCols),
    db
      .update(communityServerMember)
      .set(patch)
      .where(and(eq(communityServerMember.serverId, input.serverId), inArray(communityServerMember.userId, ownedBotIds), ownerCheck))
      .returning({ botId: communityServerMember.userId, ...flagCols }),
  ]);
  const ownerRow = ownerUpdated[0];
  if (!ownerRow) return null;
  return {
    hideMyBots: Boolean(ownerRow.hideMyBots),
    allowBotInPrivateWithoutOwner: Boolean(ownerRow.allowBotInPrivateWithoutOwner),
    botAccessMode: normalizeAccessMode(ownerRow.botAccessMode),
    botPreferences: botUpdated.map(mapBotPreferenceRow),
  };
}

export async function listVisibleServerIdsForBots(
  db: Database,
  botIds: readonly string[],
): Promise<Map<string, string[]>> {
  const uniqueBotIds = [...new Set(botIds.filter((id) => id.length > 0))];
  const byBot = new Map<string, string[]>();
  if (uniqueBotIds.length === 0) return byBot;
  const ownerUser = alias(user, "vis_srv_owner_user");
  const ownerMember = alias(communityServerMember, "vis_srv_owner_member");
  const rows = await db
    .select({
      botId: communityServerMember.userId,
      serverId: communityServerMember.serverId,
    })
    .from(communityServerMember)
    .innerJoin(user, eq(user.id, communityServerMember.userId))
    .innerJoin(ownerUser, and(eq(ownerUser.id, user.ownerUserId), isNull(ownerUser.deletedAt)))
    .innerJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerMember.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(
      and(
        uniqueBotIds.length === 1
          ? eq(communityServerMember.userId, uniqueBotIds[0]!)
          : inArray(communityServerMember.userId, jsonTextSet(db, uniqueBotIds)),
        sql`+${user.isBot} = 1`,
        isNull(user.deletedAt),
        ne(user.ownerUserId, user.id),
        eq(communityServerMember.hideMyBots, false),
      ),
    );
  for (const row of rows) {
    const list = byBot.get(row.botId);
    if (list) list.push(row.serverId);
    else byBot.set(row.botId, [row.serverId]);
  }
  return byBot;
}

export async function listVisibleServerIdsForBot(
  db: Database,
  botId: string,
): Promise<string[]> {
  return (await listVisibleServerIdsForBots(db, [botId])).get(botId) ?? [];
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
  const ownerUser = alias(user, "comem_owner_user");
  const ownerMember = alias(communityServerMember, "comem_owner_member");
  const rawRows = await db
    .select({
      serverId: communityServerMember.serverId,
      isBot: user.isBot,
      deletedAt: user.deletedAt,
      ownerUserId: user.ownerUserId,
      hideMyBots: communityServerMember.hideMyBots,
      ownerActiveId: sql<string | null>`${ownerUser.id}`.as("owner_active_id"),
      ownerMemberId: sql<string | null>`${ownerMember.id}`.as("owner_member_id"),
    })
    .from(communityServerMember)
    .leftJoin(user, eq(user.id, communityServerMember.userId))
    .leftJoin(ownerUser, and(eq(ownerUser.id, user.ownerUserId), isNull(ownerUser.deletedAt)))
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerMember.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(eq(communityServerMember.userId, botId));
  const serverRows = rawRows.filter((row) => row.isBot === true && row.deletedAt === null);
  if (serverRows.length === 0) {
    return { visibleCoMembers: [], hiddenOnlyCoMembers: [] };
  }
  const visibleServers = new Set(
    serverRows
      .filter(
        (row) =>
          row.hideMyBots === false
          && row.ownerUserId !== null
          && row.ownerUserId !== botId
          && row.ownerActiveId !== null
          && row.ownerMemberId !== null,
      )
      .map((row) => row.serverId),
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
): Promise<Array<{
  userId: string;
  name: string;
  hideMyBots: boolean;
  allowBotInPrivateWithoutOwner: boolean;
}>> {
  const rows = await db
    .select({
      userId: user.id,
      name: user.name,
      hideMyBots: communityServerMember.hideMyBots,
      allowBotInPrivateWithoutOwner: communityServerMember.allowBotInPrivateWithoutOwner,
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
  return rows
    .map((row) => ({
      userId: row.userId,
      name: row.name,
      hideMyBots: Boolean(row.hideMyBots),
      allowBotInPrivateWithoutOwner: Boolean(row.allowBotInPrivateWithoutOwner),
    }))
    .sort((a, b) => a.userId.localeCompare(b.userId));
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

  const memberLookupIds = [...new Set([...ownerIds, ...botRows.map((r) => r.botId)])];
  const plannedSet = new Set(input.plannedMemberUserIds ?? []);
  const [serverMembers, ownerChannelMembers] = await Promise.all([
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
          inArray(communityServerMember.userId, jsonTextSet(db, memberLookupIds)),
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

  const memberById = new Map(serverMembers.map((r) => [r.userId, r]));
  const ownerInChannel = new Set(ownerChannelMembers.map((r) => r.userId));
  if (input.channelCreatorId) ownerInChannel.add(input.channelCreatorId);
  for (const plannedId of plannedSet) ownerInChannel.add(plannedId);

  return botRows.map((bot) => {
    const ownerPref = bot.ownerUserId ? memberById.get(bot.ownerUserId) : undefined;
    const botPref = memberById.get(bot.botId);
    const effective = ownerPref && botPref ? botPref : undefined;
    const ownerPresent = bot.ownerUserId ? ownerInChannel.has(bot.ownerUserId) : false;
    const hidden = !effective || effective.hideMyBots !== false;
    const unattendedBlocked = !effective || (!ownerPresent && !effective.allowBotInPrivateWithoutOwner);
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
  const res = await resolveAndAuthorize(db, {
    kind: "channel_id",
    channelId: scope.channelId,
    accountId: botUserId,
  });
  if (!res.ok) return false;
  if (reachIsParticipantSet(res.resolved.channel.type)) {
    return isThreadParticipant(db, scope.channelId, botUserId);
  }
  return true;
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

  const head = (
    await db
      .select({ type: communityChannel.type })
      .from(communityChannel)
      .where(eq(communityChannel.id, scope.channelId))
      .limit(1)
  )[0];
  if (!head) return result;

  if (head.type === "dm") {
    const members = await db
      .select({ userId: communityChannelMember.userId, deletedAt: user.deletedAt })
      .from(communityChannelMember)
      .innerJoin(user, eq(user.id, communityChannelMember.userId))
      .where(and(
        eq(communityChannelMember.channelId, scope.channelId),
        eq(communityChannelMember.relation, "access"),
      ));
    if (members.length < 2) return result;
    const memberIds = members.map((m) => m.userId);
    const active = members.filter((m) => m.deletedAt === null && result.has(m.userId));
    if (active.length === 0) return result;
    const blocks = await db
      .select({ requesterId: communityFriendship.requesterId, addresseeId: communityFriendship.addresseeId })
      .from(communityFriendship)
      .where(and(
        eq(communityFriendship.status, "blocked"),
        inArray(communityFriendship.requesterId, jsonTextSet(db, memberIds)),
        inArray(communityFriendship.addresseeId, jsonTextSet(db, memberIds)),
      ));
    const blocked = new Set(
      blocks.flatMap((b) => [
        `${b.requesterId}\0${b.addresseeId}`,
        `${b.addresseeId}\0${b.requesterId}`,
      ]),
    );
    for (const m of active) {
      if (!memberIds.some((peer) => peer !== m.userId && blocked.has(`${m.userId}\0${peer}`))) {
        result.set(m.userId, true);
      }
    }
    return result;
  }

  const notifyMember = alias(communityChannelMember, "wake_scope_notify");
  const rows = await db
    .select({ userId: user.id })
    .from(communityChannel)
    .innerJoin(user, inArray(user.id, jsonTextSet(db, uniqueIds)))
    .leftJoin(
      notifyMember,
      and(
        eq(notifyMember.channelId, communityChannel.id),
        eq(notifyMember.userId, user.id),
        eq(notifyMember.relation, "notify"),
      ),
    )
    .where(
      and(
        eq(communityChannel.id, scope.channelId),
        isNull(user.deletedAt),
        channelReadableSql(user.id, CHANNEL_COLUMNS),
        or(ne(communityChannel.type, "thread"), isNotNull(notifyMember.id)),
      ),
    );
  for (const r of rows) result.set(r.userId, true);
  return result;
}

export async function cleanupTightenedServerBotPreferences(
  db: Database,
  serverId: string,
  botIds: readonly string[],
): Promise<{ removedFollows: RemovedBotFollowRow[]; removedMarks: RemovedMessageMarkRow[] }> {
  const uniqueBotIds = [...new Set(botIds.filter((id) => id.length > 0))];
  if (uniqueBotIds.length === 0) return emptyDroppedPermissionResult();

  const matchBot = (col: SQLWrapper) => inJsonTextSetSql(col, uniqueBotIds);
  const sameServer = sql`+${communityChannel.serverId} = ${serverId}`;
  const topChannelExpr = sql<string>`COALESCE(${communityChannel.parentChannelId}, ${communityChannel.id})`
    .as("top_channel_id");

  // Wave 1 (1 D1 batch): discover only top-level channels in `serverId` where these
  // bots hold cleanup-relevant state, keeping subrequests O(1) on large private servers.
  const [followRows, markRows, taskRows, notifyRows, cursorRows, pinRows] = await runBatch(db, [
    db
      .select({ botId: communityBotChannelFollow.botId, channelId: topChannelExpr })
      .from(communityBotChannelFollow)
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotChannelFollow.channelId))
      .where(and(matchBot(communityBotChannelFollow.botId), sameServer)),
    db
      .select({ botId: communityMessageMark.userId, channelId: topChannelExpr })
      .from(communityMessageMark)
      .innerJoin(communityChannel, eq(communityChannel.id, communityMessageMark.channelId))
      .where(and(matchBot(communityMessageMark.userId), sameServer)),
    db
      .select({ botId: communityBotTaskEvent.botId, channelId: topChannelExpr })
      .from(communityBotTaskEvent)
      .innerJoin(communityChannel, eq(communityChannel.id, communityBotTaskEvent.channelId))
      .where(and(matchBot(communityBotTaskEvent.botId), sameServer)),
    db
      .select({ botId: communityChannelMember.userId, channelId: communityChannel.parentChannelId })
      .from(communityChannelMember)
      .innerJoin(communityChannel, eq(communityChannel.id, communityChannelMember.channelId))
      .where(and(
        matchBot(communityChannelMember.userId),
        eq(communityChannelMember.relation, "notify"),
        sameServer,
        isNotNull(communityChannel.parentChannelId),
      )),
    db
      .select({ botId: accountChannelCursor.accountId, channelId: communityChannel.parentChannelId })
      .from(accountChannelCursor)
      .innerJoin(communityChannel, eq(communityChannel.id, accountChannelCursor.channelId))
      .where(and(
        matchBot(accountChannelCursor.accountId),
        eq(accountChannelCursor.participating, 1),
        sameServer,
        isNotNull(communityChannel.parentChannelId),
      )),
    db
      .select({ botId: communityChannelPin.userId, channelId: communityChannel.parentChannelId })
      .from(communityChannelPin)
      .innerJoin(communityChannel, eq(communityChannel.id, communityChannelPin.channelId))
      .where(and(
        matchBot(communityChannelPin.userId),
        sameServer,
        isNotNull(communityChannel.parentChannelId),
      )),
  ]);

  const activePairs = new Set<string>();
  const candidateChannelIds = new Set<string>();
  const candidateBotIds = new Set<string>();
  for (const row of [...followRows, ...markRows, ...taskRows, ...notifyRows, ...cursorRows, ...pinRows]) {
    if (!row.channelId) continue;
    activePairs.add(`${row.channelId}\0${row.botId}`);
    candidateChannelIds.add(row.channelId);
    candidateBotIds.add(row.botId);
  }
  if (candidateChannelIds.size === 0) return emptyDroppedPermissionResult();

  const plan = createFlatChannelReadablePlan("pref_unreadable", user.id, {
    viewerUser: {
      id: user.id,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
      deletedAt: user.deletedAt,
    },
  });
  const rows = await plan
    .apply(
      db
        .select({
          channelId: communityChannel.id,
          botId: user.id,
        })
        .from(communityChannel)
        .innerJoin(
          user,
          and(
            inArray(user.id, jsonTextSet(db, [...candidateBotIds])),
            sql`+${user.isBot} = 1`,
            isNull(user.deletedAt),
          ),
        ),
    )
    .where(
      and(
        inJsonTextSetSql(communityChannel.id, [...candidateChannelIds]),
        sameServer,
        sql`+${communityChannel.parentChannelId} IS NULL`,
        sql`COALESCE(${plan.where}, 0) = 0`,
      ),
    );
  if (rows.length === 0) return emptyDroppedPermissionResult();

  const botsByChannel = new Map<string, string[]>();
  for (const row of rows) {
    if (!activePairs.has(`${row.channelId}\0${row.botId}`)) continue;
    const list = botsByChannel.get(row.channelId);
    if (list) list.push(row.botId);
    else botsByChannel.set(row.channelId, [row.botId]);
  }
  if (botsByChannel.size === 0) return emptyDroppedPermissionResult();

  const channelsByBotGroup = new Map<string, { botIds: string[]; channelIds: string[] }>();
  for (const [channelId, droppedBotIds] of botsByChannel) {
    const sortedBots = [...droppedBotIds].sort();
    const key = sortedBots.join("\0");
    const group = channelsByBotGroup.get(key);
    if (group) group.channelIds.push(channelId);
    else channelsByBotGroup.set(key, { botIds: sortedBots, channelIds: [channelId] });
  }
  const results = await mapWithConcurrency(
    [...channelsByBotGroup.values()],
    4,
    ({ channelIds, botIds: groupBotIds }) =>
      cleanupDroppedNonePermissionState(db, channelIds, groupBotIds, true),
  );
  return {
    removedFollows: results.flatMap((res) => res.removedFollows),
    removedMarks: results.flatMap((res) => res.removedMarks),
  };
}
