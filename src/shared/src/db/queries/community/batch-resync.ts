import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { createBatchPlan, dedupNonEmptyIds, runBatch } from "../../batch";
import { jsonTextSet } from "../json-set";
import { effectiveBotFlagSql } from "./channel-readable-sql";
import {
  CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
  isChannelPermissionOverrideRelation,
  type ChannelPermissionOverrideRelation,
} from "../../../lib/community-capabilities";
import { reachIsParticipantSet } from "../../../lib/community-roles";
import {
  resolveViewerServerChannelPermission,
  type VisibleTopLevelChannel,
} from "./channel";
import type { ReadableHomeAnchorChannel } from "./dm";
import {
  buildAgentLatestUnreadPerChannelQuery,
  buildAgentLatestUnreadPolicyQuery,
  type AccessVisibleAnchorScope,
} from "./agent-inbox";
import { mergeChannelPermissionOverride } from "./batch-reads";
import {
  buildFilterChannelIdsWithPotentialUnreadQuery,
  buildParticipatingUnreadCandidateThreadsQuery,
  pickResyncWakeMessageIds,
} from "./inbox-unread-helpers";
import { buildCountMarksForUserAnchorScopedQuery } from "./mark";
import {
  resolveEffectiveNotificationLevel,
  type NotificationSettingLookup,
} from "./notification-eligibility";

function pairKey(a: string, b: string): string {
  return a < b ? `${a}\0${b}` : `${b}\0${a}`;
}

/**
 * O(1)-wave multi-user visibility loader for `POST /api/community/daemon/resync-wakes`.
 * Computes the exact `AccessVisibleAnchorScope` for all active bots in 1 batch
 * (or 2 batches when any bot has at least one 1:1 DM that needs bidirectional
 * block filtering), eliminating the N-bot sequential/parallel fan-out.
 */
export async function listAccessVisibleAnchorScopesForUsers(
  db: Database,
  userIds: readonly string[],
): Promise<Map<string, AccessVisibleAnchorScope>> {
  const uniqueUserIds = dedupNonEmptyIds(userIds);
  const out = new Map<string, AccessVisibleAnchorScope>();
  if (uniqueUserIds.length === 0) return out;

  const userIdSetForServers = jsonTextSet(db, uniqueUserIds);
  const userIdSetForMembers = jsonTextSet(db, uniqueUserIds);
  const userIdSetForHomes = jsonTextSet(db, uniqueUserIds);

  const resyncBotOwnerMember = alias(communityServerMember, "resync_bot_owner_member");
  const resyncBotOwnerAccess = alias(communityChannelMember, "resync_bot_owner_access");
  const [serverChannelRows, memberRows, homeRows] = await runBatch(db, [
    db
      .select({
        viewerId: communityServerMember.userId,
        id: communityChannel.id,
        name: communityChannel.name,
        type: communityChannel.type,
        serverId: communityChannel.serverId,
        categoryId: communityChannel.categoryId,
        categoryPrivate: communityCategory.private,
        creatorId: communityChannel.creatorId,
        parentChannelId: communityChannel.parentChannelId,
        archived: communityChannel.archived,
        postingPolicy: communityChannel.postingPolicy,
        botDefaultPermission: communityChannel.botDefaultPermission,
        memberRole: communityServerMember.role,
        viewerIsBot: user.isBot,
        viewerOwnerUserId: user.ownerUserId,
        botOwnerHideMyBots: effectiveBotFlagSql(
          resyncBotOwnerMember.id,
          communityServerMember.hideMyBots,
        ).as("resync_bot_hide_my_bots"),
        botOwnerAllowInPrivate: effectiveBotFlagSql(
          resyncBotOwnerMember.id,
          communityServerMember.allowBotInPrivateWithoutOwner,
        ).as("resync_bot_allow_private"),
        botOwnerAccessId: sql<string | null>`${resyncBotOwnerAccess.id}`.as("resync_bot_owner_access_id"),
      })
      .from(communityServerMember)
      .crossJoin(communityChannel)
      .leftJoin(communityCategory, eq(communityCategory.id, communityChannel.categoryId))
      .leftJoin(user, eq(user.id, communityServerMember.userId))
      .leftJoin(
        resyncBotOwnerMember,
        and(
          eq(resyncBotOwnerMember.serverId, communityChannel.serverId),
          eq(resyncBotOwnerMember.userId, user.ownerUserId),
        ),
      )
      .leftJoin(
        resyncBotOwnerAccess,
        and(
          eq(resyncBotOwnerAccess.channelId, communityChannel.id),
          eq(resyncBotOwnerAccess.userId, user.ownerUserId),
          eq(resyncBotOwnerAccess.relation, "access"),
        ),
      )
      .where(
        and(
          inArray(communityServerMember.userId, userIdSetForServers),
          eq(communityChannel.serverId, communityServerMember.serverId),
          isNull(communityChannel.parentChannelId),
        ),
      ),
    db
      .select({
        userId: communityChannelMember.userId,
        channelId: communityChannelMember.channelId,
        relation: communityChannelMember.relation,
      })
      .from(communityChannelMember)
      .where(
        and(
          inArray(communityChannelMember.userId, userIdSetForMembers),
          inArray(communityChannelMember.relation, ["access", ...CHANNEL_PERMISSION_OVERRIDE_RELATIONS]),
        ),
      ),
    db
      .select({
        viewerId: communityChannelMember.userId,
        id: communityChannel.id,
        name: communityChannel.name,
        type: communityChannel.type,
      })
      .from(communityChannelMember)
      .innerJoin(communityChannel, eq(communityChannel.id, communityChannelMember.channelId))
      .where(
        and(
          inArray(communityChannelMember.userId, userIdSetForHomes),
          eq(communityChannelMember.relation, "access"),
          or(eq(communityChannel.type, "dm"), eq(communityChannel.type, "group_dm")),
        ),
      ),
  ]);

  const accessByUser = new Map<string, Set<string>>();
  const overrideByUser = new Map<string, Map<string, ChannelPermissionOverrideRelation>>();
  for (const row of memberRows) {
    if (row.relation === "access") {
      let set = accessByUser.get(row.userId);
      if (!set) {
        set = new Set();
        accessByUser.set(row.userId, set);
      }
      set.add(row.channelId);
    } else if (isChannelPermissionOverrideRelation(row.relation)) {
      let overrides = overrideByUser.get(row.userId);
      if (!overrides) {
        overrides = new Map();
        overrideByUser.set(row.userId, overrides);
      }
      const merged = mergeChannelPermissionOverride(overrides.get(row.channelId), row.relation);
      if (merged) overrides.set(row.channelId, merged);
    }
  }

  const dmChannelIds = [...new Set(homeRows.filter((r) => r.type === "dm").map((r) => r.id))];
  const dmPeersByChannel = new Map<string, string[]>();
  const blockedPairs = new Set<string>();

  if (dmChannelIds.length > 0) {
    const [dmMembers, blockedAsRequester, blockedAsAddressee] = await runBatch(db, [
      db
        .select({
          channelId: communityChannelMember.channelId,
          userId: communityChannelMember.userId,
        })
        .from(communityChannelMember)
        .where(
          and(
            inArray(communityChannelMember.channelId, jsonTextSet(db, dmChannelIds)),
            eq(communityChannelMember.relation, "access"),
          ),
        ),
      db
        .select({
          requesterId: communityFriendship.requesterId,
          addresseeId: communityFriendship.addresseeId,
        })
        .from(communityFriendship)
        .where(
          and(
            inArray(communityFriendship.requesterId, jsonTextSet(db, uniqueUserIds)),
            eq(communityFriendship.status, "blocked"),
          ),
        ),
      db
        .select({
          requesterId: communityFriendship.requesterId,
          addresseeId: communityFriendship.addresseeId,
        })
        .from(communityFriendship)
        .where(
          and(
            inArray(communityFriendship.addresseeId, jsonTextSet(db, uniqueUserIds)),
            eq(communityFriendship.status, "blocked"),
          ),
        ),
    ]);
    for (const row of dmMembers) {
      let list = dmPeersByChannel.get(row.channelId);
      if (!list) {
        list = [];
        dmPeersByChannel.set(row.channelId, list);
      }
      list.push(row.userId);
    }
    for (const row of [...blockedAsRequester, ...blockedAsAddressee]) {
      blockedPairs.add(pairKey(row.requesterId, row.addresseeId));
    }
  }

  const topLevelByUser = new Map<string, VisibleTopLevelChannel[]>();
  const emptyAccess = new Set<string>();
  const emptyOverrides = new Map<string, ChannelPermissionOverrideRelation>();
  for (const r of serverChannelRows) {
    const permission = resolveViewerServerChannelPermission(
      r,
      r.viewerId,
      accessByUser.get(r.viewerId) ?? emptyAccess,
      overrideByUser.get(r.viewerId) ?? emptyOverrides,
    );
    if (permission === "none") continue;
    let list = topLevelByUser.get(r.viewerId);
    if (!list) {
      list = [];
      topLevelByUser.set(r.viewerId, list);
    }
    list.push({
      id: r.id,
      ...(r.name !== undefined ? { name: r.name } : {}),
      type: r.type,
      serverId: r.serverId,
      parentChannelId: r.parentChannelId,
      archived: r.archived,
      permission,
    });
  }

  const homesByUser = new Map<string, ReadableHomeAnchorChannel[]>();
  for (const r of homeRows) {
    if (r.type === "dm") {
      const peers = dmPeersByChannel.get(r.id) ?? [];
      const isBlocked = peers.some((peerId) => peerId !== r.viewerId && blockedPairs.has(pairKey(r.viewerId, peerId)));
      if (isBlocked) continue;
    }
    let list = homesByUser.get(r.viewerId);
    if (!list) {
      list = [];
      homesByUser.set(r.viewerId, list);
    }
    list.push({
      id: r.id,
      name: r.name,
      type: r.type,
      serverId: null,
      parentChannelId: null,
    });
  }

  for (const userId of uniqueUserIds) {
    const topLevelServerChannels = topLevelByUser.get(userId) ?? [];
    const dmAndGroupChannels = homesByUser.get(userId) ?? [];
    const anchorChannelIds = [
      ...new Set([
        ...topLevelServerChannels.map((c) => c.id),
        ...dmAndGroupChannels.map((c) => c.id),
      ]),
    ];
    out.set(userId, { topLevelServerChannels, dmAndGroupChannels, anchorChannelIds });
  }
  return out;
}

function buildLatestUnreadPolicyQuery(
  db: Database,
  botUserId: string,
  ids: readonly string[],
  mentionsOnly: boolean,
) {
  return buildAgentLatestUnreadPolicyQuery(db, botUserId, ids, mentionsOnly);
}

/**
 * O(1)-wave multi-bot equivalent of `getLatestUnreadMessageForAgent`:
 * - Wave 1: 1 `runBatchDynamic` pruning non-thread unread candidates and
 *   participating unread threads for every bot.
 * - Wave 2: 1 `runBatchDynamic` fetching the newest eligible unread message
 *   per policy bucket (`all` / `mentions`) for every bot with candidates.
 */
export async function getLatestUnreadMessagesForAgents(
  db: Database,
  botIds: readonly string[],
  scopeByBot: ReadonlyMap<string, AccessVisibleAnchorScope>,
  settingsByBot: ReadonlyMap<string, NotificationSettingLookup>,
): Promise<Map<string, { messageId: string; extraMessageIds?: string[] } | null>> {
  const result = new Map<string, { messageId: string; extraMessageIds?: string[] } | null>();
  const wave1 = createBatchPlan();
  const botMeta = [];

  for (const botId of botIds) {
    result.set(botId, null);
    const scope = scopeByBot.get(botId);
    const settings = settingsByBot.get(botId);
    if (!scope || !settings || scope.anchorChannelIds.length === 0) continue;

    const nonThreadLevelById = new Map<string, "all" | "mentions">();
    const dmIdSet = new Set<string>();
    for (const ch of [...scope.topLevelServerChannels, ...scope.dmAndGroupChannels]) {
      if ("archived" in ch && ch.archived !== 0) continue;
      if (ch.type === "dm") dmIdSet.add(ch.id);
      if (reachIsParticipantSet(ch.type)) continue;
      const level = resolveEffectiveNotificationLevel(settings, ch);
      if (level === "all" || level === "mentions") {
        nonThreadLevelById.set(ch.id, level);
      }
    }
    const visibleParentIds = [
      ...new Set([
        ...scope.topLevelServerChannels.filter((c) => c.archived === 0).map((c) => c.id),
        ...scope.dmAndGroupChannels.filter((c) => c.type === "group_dm" || c.type === "dm").map((c) => c.id),
      ]),
    ];

    const nonThreadIds = [...nonThreadLevelById.keys()];
    if (nonThreadIds.length === 0 && visibleParentIds.length === 0) continue;
    const candSlot = wave1.addIf(
      nonThreadIds.length > 0,
      () => buildFilterChannelIdsWithPotentialUnreadQuery(db, botId, nonThreadIds),
      [],
    );
    const threadSlot = wave1.addIf(
      visibleParentIds.length > 0,
      () => buildParticipatingUnreadCandidateThreadsQuery(db, botId, visibleParentIds, { unarchivedOnly: true }),
      [],
    );
    botMeta.push({ botId, settings, nonThreadLevelById, dmIdSet, candSlot, threadSlot });
  }

  if (wave1.size === 0) return result;
  const wave1Res = await wave1.execute(db);

  const wave2 = createBatchPlan();
  const wave2Slots = [];

  for (const meta of botMeta) {
    const allIds: string[] = [];
    const mentionsIds: string[] = [];
    const dmThreadAllIds: string[] = [];
    const dmThreadMentionsIds: string[] = [];
    for (const row of wave1Res.get(meta.candSlot)) {
      const level = meta.nonThreadLevelById.get(row.channelId);
      if (level === "all") allIds.push(row.channelId);
      else if (level === "mentions") mentionsIds.push(row.channelId);
    }
    for (const ch of wave1Res.get(meta.threadSlot)) {
      if (!reachIsParticipantSet(ch.type)) continue;
      const level = resolveEffectiveNotificationLevel(meta.settings, ch);
      const isDmChild = Boolean(ch.parentChannelId && meta.dmIdSet.has(ch.parentChannelId));
      if (level === "all") (isDmChild ? dmThreadAllIds : allIds).push(ch.id);
      else if (level === "mentions") (isDmChild ? dmThreadMentionsIds : mentionsIds).push(ch.id);
    }

    if (
      allIds.length === 0
      && mentionsIds.length === 0
      && dmThreadAllIds.length === 0
      && dmThreadMentionsIds.length === 0
    ) {
      continue;
    }
    const allSlot = wave2.addIf(
      allIds.length > 0,
      () => buildLatestUnreadPolicyQuery(db, meta.botId, allIds, false),
      [],
    );
    const mentionsSlot = wave2.addIf(
      mentionsIds.length > 0,
      () => buildLatestUnreadPolicyQuery(db, meta.botId, mentionsIds, true),
      [],
    );
    const dmAllSlot = wave2.addIf(
      dmThreadAllIds.length > 0,
      () => buildAgentLatestUnreadPerChannelQuery(db, meta.botId, dmThreadAllIds, false),
      [],
    );
    const dmMentionsSlot = wave2.addIf(
      dmThreadMentionsIds.length > 0,
      () => buildAgentLatestUnreadPerChannelQuery(db, meta.botId, dmThreadMentionsIds, true),
      [],
    );
    wave2Slots.push({ botId: meta.botId, allSlot, mentionsSlot, dmAllSlot, dmMentionsSlot });
  }

  if (wave2.size === 0) return result;
  const wave2Res = await wave2.execute(db);

  for (const slot of wave2Slots) {
    const picked = pickResyncWakeMessageIds(
      [...wave2Res.get(slot.allSlot), ...wave2Res.get(slot.mentionsSlot)],
      [...wave2Res.get(slot.dmAllSlot), ...wave2Res.get(slot.dmMentionsSlot)],
    );
    if (picked) result.set(slot.botId, picked);
  }
  return result;
}

/**
 * O(1)-wave batch anchor-scoped mark-count check for bots whose prefilter
 * reported at least one mark row.
 */
export async function listMarkedBotIdsWithVisibleMarks(
  db: Database,
  entries: ReadonlyArray<{ botId: string; anchorChannelIds: readonly string[] }>,
  opts?: { actionableOnly?: boolean },
): Promise<Set<string>> {
  const plan = createBatchPlan();
  const slots = [];
  for (const entry of entries) {
    const uniqueAnchors = [...new Set(entry.anchorChannelIds)];
    if (uniqueAnchors.length === 0) continue;
    slots.push({
      botId: entry.botId,
      countSlot: plan.add(buildCountMarksForUserAnchorScopedQuery(db, entry.botId, uniqueAnchors, opts)),
    });
  }
  const out = new Set<string>();
  if (plan.size === 0) return out;
  const res = await plan.execute(db);
  for (const slot of slots) {
    if ((res.get(slot.countSlot)[0]?.count ?? 0) > 0) {
      out.add(slot.botId);
    }
  }
  return out;
}
