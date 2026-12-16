import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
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
import { runBatch, runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import {
  CHANNEL_PERMISSION_OVERRIDE_RELATIONS,
  isChannelPermissionOverrideRelation,
  resolveChannelPermission,
  type ChannelPermissionOverrideRelation,
} from "../../../lib/community-capabilities";
import { reachIsParticipantSet } from "../../../lib/community-roles";
import type { VisibleTopLevelChannel } from "./channel";
import type { ReadableHomeAnchorChannel } from "./dm";
import {
  buildAgentLatestUnreadPolicyQuery,
  type AccessVisibleAnchorScope,
} from "./agent-inbox";
import {
  buildFilterChannelIdsWithPotentialUnreadQuery,
  buildParticipatingUnreadCandidateThreadsQuery,
  type ParticipatingCandidateThread,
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
  const uniqueUserIds = [...new Set(userIds.filter((id) => id.length > 0))];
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
        botOwnerHideMyBots: resyncBotOwnerMember.hideMyBots,
        botOwnerAllowInPrivate: resyncBotOwnerMember.allowBotInPrivateWithoutOwner,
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
      // Match `foldUserChannelAccessAndOverrides` strict precedence: `perm_none` always wins.
      if (row.relation === "perm_none" || overrides.get(row.channelId) !== "perm_none") {
        overrides.set(row.channelId, row.relation);
      }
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
  for (const r of serverChannelRows) {
    const isPrivate = r.categoryId != null && r.categoryPrivate === 1;
    const accessSet = accessByUser.get(r.viewerId);
    if (!isPrivate || r.creatorId === r.viewerId || accessSet?.has(r.id)) {
      if (
        isPrivate
        && r.viewerIsBot
        && r.viewerOwnerUserId
        && r.botOwnerAllowInPrivate !== true
        && r.creatorId !== r.viewerOwnerUserId
        && r.botOwnerAccessId === null
      ) {
        continue;
      }
      const effectiveIsBot = Boolean(r.viewerIsBot) && r.botOwnerHideMyBots === false;
      const permission = resolveChannelPermission(
        { postingPolicy: r.postingPolicy, botDefaultPermission: r.botDefaultPermission },
        { userId: r.viewerId, role: r.memberRole, isBot: effectiveIsBot },
        overrideByUser.get(r.viewerId)?.get(r.id),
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
): Promise<Map<string, { messageId: string } | null>> {
  const result = new Map<string, { messageId: string } | null>();
  const botMeta: Array<{
    botId: string;
    settings: NotificationSettingLookup;
    nonThreadLevelById: Map<string, "all" | "mentions">;
    readOnlyAnchorIds: Set<string>;
    candIdx: number;
    threadIdx: number;
  }> = [];

  const wave1Statements: BatchItem<"sqlite">[] = [];
  for (const botId of botIds) {
    result.set(botId, null);
    const scope = scopeByBot.get(botId);
    const settings = settingsByBot.get(botId);
    if (!scope || !settings || scope.anchorChannelIds.length === 0) continue;

    const nonThreadLevelById = new Map<string, "all" | "mentions">();
    const readOnlyAnchorIds = new Set<string>();
    for (const ch of scope.topLevelServerChannels) {
      if (ch.permission === "read") readOnlyAnchorIds.add(ch.id);
    }
    for (const ch of [...scope.topLevelServerChannels, ...scope.dmAndGroupChannels]) {
      if (reachIsParticipantSet(ch.type)) continue;
      const rawLevel = resolveEffectiveNotificationLevel(settings, ch);
      const level = readOnlyAnchorIds.has(ch.id) && rawLevel === "all" ? "mentions" : rawLevel;
      if (level === "all" || level === "mentions") {
        nonThreadLevelById.set(ch.id, level);
      }
    }
    const visibleParentIds = [
      ...new Set([
        ...scope.topLevelServerChannels.map((c) => c.id),
        ...scope.dmAndGroupChannels.filter((c) => c.type === "group_dm").map((c) => c.id),
      ]),
    ];

    const nonThreadIds = [...nonThreadLevelById.keys()];
    let candIdx = -1;
    let threadIdx = -1;
    if (nonThreadIds.length > 0) {
      candIdx = wave1Statements.length;
      wave1Statements.push(buildFilterChannelIdsWithPotentialUnreadQuery(db, botId, nonThreadIds));
    }
    if (visibleParentIds.length > 0) {
      threadIdx = wave1Statements.length;
      wave1Statements.push(buildParticipatingUnreadCandidateThreadsQuery(db, botId, visibleParentIds));
    }
    if (candIdx >= 0 || threadIdx >= 0) {
      botMeta.push({ botId, settings, nonThreadLevelById, readOnlyAnchorIds, candIdx, threadIdx });
    }
  }

  if (wave1Statements.length === 0) return result;
  const wave1Results = await runBatchDynamic(db, wave1Statements);

  const wave2Statements: BatchItem<"sqlite">[] = [];
  const wave2Slots: Array<{ botId: string; allIdx: number; mentionsIdx: number }> = [];

  for (const meta of botMeta) {
    const candidateNonThreadRows = meta.candIdx >= 0
      ? (wave1Results[meta.candIdx] as Array<{ channelId: string }>)
      : [];
    const candidateThreads = meta.threadIdx >= 0
      ? (wave1Results[meta.threadIdx] as ParticipatingCandidateThread[])
      : [];

    const allIds: string[] = [];
    const mentionsIds: string[] = [];
    for (const row of candidateNonThreadRows) {
      const level = meta.nonThreadLevelById.get(row.channelId);
      if (level === "all") allIds.push(row.channelId);
      else if (level === "mentions") mentionsIds.push(row.channelId);
    }
    for (const ch of candidateThreads) {
      if (!reachIsParticipantSet(ch.type)) continue;
      const rawLevel = resolveEffectiveNotificationLevel(meta.settings, ch);
      const level = ch.parentChannelId && meta.readOnlyAnchorIds.has(ch.parentChannelId) && rawLevel === "all"
        ? "mentions"
        : rawLevel;
      if (level === "all") allIds.push(ch.id);
      else if (level === "mentions") mentionsIds.push(ch.id);
    }

    let allIdx = -1;
    let mentionsIdx = -1;
    if (allIds.length > 0) {
      allIdx = wave2Statements.length;
      wave2Statements.push(buildLatestUnreadPolicyQuery(db, meta.botId, allIds, false));
    }
    if (mentionsIds.length > 0) {
      mentionsIdx = wave2Statements.length;
      wave2Statements.push(buildLatestUnreadPolicyQuery(db, meta.botId, mentionsIds, true));
    }
    if (allIdx >= 0 || mentionsIdx >= 0) {
      wave2Slots.push({ botId: meta.botId, allIdx, mentionsIdx });
    }
  }

  if (wave2Statements.length === 0) return result;
  const wave2Results = await runBatchDynamic(db, wave2Statements);

  for (const slot of wave2Slots) {
    const allWinners = slot.allIdx >= 0
      ? (wave2Results[slot.allIdx] as Array<{ id: string; createdAt: string }>)
      : [];
    const mentionWinners = slot.mentionsIdx >= 0
      ? (wave2Results[slot.mentionsIdx] as Array<{ id: string; createdAt: string }>)
      : [];
    const winners = [...allWinners, ...mentionWinners];
    if (winners.length === 0) continue;
    let best = winners[0]!;
    for (const w of winners) {
      if (w.createdAt > best.createdAt) best = w;
    }
    result.set(slot.botId, { messageId: best.id });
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
): Promise<Set<string>> {
  const statements: BatchItem<"sqlite">[] = [];
  const botIds: string[] = [];
  for (const entry of entries) {
    const uniqueAnchors = [...new Set(entry.anchorChannelIds)];
    if (uniqueAnchors.length === 0) continue;
    statements.push(buildCountMarksForUserAnchorScopedQuery(db, entry.botId, uniqueAnchors));
    botIds.push(entry.botId);
  }
  const out = new Set<string>();
  if (statements.length === 0) return out;
  const results = await runBatchDynamic(db, statements);
  for (let i = 0; i < botIds.length; i++) {
    const rows = results[i] as Array<{ count: number }>;
    if ((rows[0]?.count ?? 0) > 0) {
      out.add(botIds[i]!);
    }
  }
  return out;
}
