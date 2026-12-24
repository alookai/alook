import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { Database } from "../../db";
import { createBatchPlan } from "../../db/batch";
import { jsonTextSet } from "../../db/queries/json-set";
import {
  accountChannelCursor,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityMessage,
  communityNotificationSetting,
  communityServer,
  communityServerMember,
} from "../../db/community-schema";
import { communityBotBinding } from "../../db/community-machine-schema";
import { user } from "../../db/schema";
import type { NotificationLevelValue } from "../../constants/community";
import { isChannelDefaultNotificationLevel } from "../notification-level";
import {
  buildUserChannelAccessAndOverridesQuery,
  CHANNEL_COLUMNS,
  VIEWER_BOT_OWNER_MEMBER,
  VIEWER_BOT_VISIBILITY_COLUMNS,
  foldUserChannelAccessAndOverrides,
  joinViewerBotVisibility,
  resolveViewerServerChannelPermission,
  type CommunityChannelRow,
  type VisibleTopLevelChannel,
} from "../../db/queries/community/channel";
import type { NotificationSettingLookup } from "../../db/queries/community/notification-eligibility";
import type { ParticipatingCandidateThread } from "../../db/queries/community/inbox-unread-helpers";

/**
 * Shared Wave-2 account discovery queries for `GET /users/me/attention`,
 * `POST /users/me/inbox/pull`, and `GET /servers/channels?view=recent`
 * (0 SCAN, 0 TEMP B-TREE, unique batch aliases).
 */
export function buildAccountTopLevelChannelsWithMetaQuery(
  db: Database,
  userId: string,
  serverIds?: readonly string[],
) {
  return joinViewerBotVisibility(
    db
      .select({
        ...CHANNEL_COLUMNS,
        lastSeq: communityChannel.lastSeq,
        lastVisibleSeq: communityChannel.lastVisibleSeq,
        cursorReadSeq: sql<number | null>`${accountChannelCursor.readSeq}`.as("cursor_read_seq"),
        cursorFloorSeq: sql<number | null>`${accountChannelCursor.floorSeq}`.as("cursor_floor_seq"),
        cursorReadMessageId: sql<string | null>`${accountChannelCursor.readMessageId}`.as(
          "cursor_read_message_id",
        ),
        categoryPrivate: communityCategory.private,
        memberRole: communityServerMember.role,
        ...VIEWER_BOT_VISIBILITY_COLUMNS,
        srvId: sql<string>`${communityServer.id}`.as("srv_id"),
        srvName: sql<string>`${communityServer.name}`.as("srv_name"),
        srvDiscriminator: sql<string>`${communityServer.discriminator}`.as("srv_discriminator"),
        srvDefaultNotificationLevel: sql<string>`${communityServer.defaultNotificationLevel}`.as(
          "srv_default_notification_level",
        ),
      })
      .from(user)
      .crossJoin(communityServerMember)
      .innerJoin(communityServer, eq(communityServer.id, communityServerMember.serverId))
      .leftJoin(
        VIEWER_BOT_OWNER_MEMBER,
        and(
          sql`+${user.isBot} = 1`,
          isNotNull(user.ownerUserId),
          eq(VIEWER_BOT_OWNER_MEMBER.serverId, communityServerMember.serverId),
          eq(VIEWER_BOT_OWNER_MEMBER.userId, user.ownerUserId),
        ),
      )
      .leftJoin(
        communityChannel,
        and(
          eq(communityChannel.serverId, communityServerMember.serverId),
          isNull(communityChannel.parentChannelId),
        ),
      ),
    userId,
    communityServerMember.serverId,
    { userPrejoined: true, ownerMemberPrejoined: true },
  )
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityChannel.id),
      ),
    )
    .where(
      serverIds && serverIds.length > 0
        ? and(
            eq(user.id, userId),
            eq(communityServerMember.userId, user.id),
            inArray(communityServerMember.serverId, jsonTextSet(db, serverIds)),
          )
        : and(eq(user.id, userId), eq(communityServerMember.userId, user.id)),
    );
}

const isBlockedWhere = (userId: string) =>
  or(
    and(eq(communityFriendship.requesterId, userId), eq(communityFriendship.status, "blocked")),
    and(eq(communityFriendship.addresseeId, userId), eq(communityFriendship.status, "blocked")),
  );

export function buildAccountFriendshipAttentionQuery(db: Database, userId: string) {
  return db
    .select({
      id: communityFriendship.id,
      status: communityFriendship.status,
      requesterId: communityFriendship.requesterId,
      addresseeId: communityFriendship.addresseeId,
      createdAt: communityFriendship.createdAt,
      reqName: sql<string | null>`${user.name}`.as("req_name"),
      reqDiscriminator: sql<string | null>`${user.discriminator}`.as("req_discriminator"),
      reqImage: sql<string | null>`${user.image}`.as("req_image"),
      reqAvatarVersion: sql<number | null>`${user.avatarVersion}`.as("req_avatar_version"),
    })
    .from(communityFriendship)
    .leftJoin(
      user,
      and(eq(communityFriendship.status, "pending"), eq(user.id, communityFriendship.requesterId)),
    )
    .where(
      or(
        and(
          eq(communityFriendship.addresseeId, userId),
          eq(communityFriendship.status, "pending"),
          isNull(communityFriendship.needsOwnerApproval),
        ),
        isBlockedWhere(userId),
      ),
    );
}

export function buildAccountBlockedPeerIdsQuery(db: Database, userId: string) {
  return db
    .select({
      requesterId: communityFriendship.requesterId,
      addresseeId: communityFriendship.addresseeId,
    })
    .from(communityFriendship)
    .where(isBlockedWhere(userId));
}

export function buildAccountHomeChannelsWithCursorQuery(
  db: Database,
  userId: string,
  opts?: { includeWorkThreads?: boolean },
) {
  const peerMember = alias(communityChannelMember, "home_dm_peer_member");
  const peerUser = alias(user, "home_dm_peer_user");
  const wtViewer = alias(user, "home_wt_viewer");
  const wtBinding = alias(communityBotBinding, "home_wt_binding");
  const includeWt = opts?.includeWorkThreads === true;

  const base = db
    .select({
      ...CHANNEL_COLUMNS,
      lastSeq: communityChannel.lastSeq,
      lastVisibleSeq: communityChannel.lastVisibleSeq,
      cursorReadSeq: sql<number | null>`${accountChannelCursor.readSeq}`.as("home_cursor_read_seq"),
      cursorFloorSeq: sql<number | null>`${accountChannelCursor.floorSeq}`.as(
        "home_cursor_floor_seq",
      ),
      cursorHasUnread: sql<number | null>`${accountChannelCursor.hasUnread}`.as(
        "home_cursor_has_unread",
      ),
      peerUserId: sql<string | null>`${peerUser.id}`.as("home_peer_user_id"),
      peerName: sql<string | null>`${peerUser.name}`.as("home_peer_name"),
      peerDiscriminator: sql<string | null>`${peerUser.discriminator}`.as("home_peer_discriminator"),
      peerImage: sql<string | null>`${peerUser.image}`.as("home_peer_image"),
      peerAvatarVersion: sql<number | null>`${peerUser.avatarVersion}`.as(
        "home_peer_avatar_version",
      ),
      peerDeletedAt: sql<string | null>`${peerUser.deletedAt}`.as("home_peer_deleted_at"),
    })
    .from(communityChannelMember)
    .innerJoin(communityChannel, eq(communityChannel.id, communityChannelMember.channelId))
    .leftJoin(
      accountChannelCursor,
      and(
        eq(accountChannelCursor.accountId, userId),
        eq(accountChannelCursor.channelId, communityChannel.id),
      ),
    )
    .leftJoin(
      peerMember,
      and(
        sql`${communityChannel.type} = 'dm'`,
        eq(peerMember.channelId, communityChannel.id),
        eq(peerMember.relation, "access"),
        ne(peerMember.userId, userId),
      ),
    )
    .leftJoin(peerUser, eq(peerUser.id, peerMember.userId));

  const joined = includeWt
    ? base
        .leftJoin(
          wtViewer,
          and(
            sql`${communityChannel.type} = 'work_thread'`,
            eq(wtViewer.id, communityChannelMember.userId),
          ),
        )
        .leftJoin(
          wtBinding,
          and(sql`${communityChannel.type} = 'work_thread'`, eq(wtBinding.userId, wtViewer.id)),
        )
    : base;

  const typePred = includeWt
    ? or(
        eq(communityChannel.type, "dm"),
        eq(communityChannel.type, "group_dm"),
        and(
          eq(communityChannel.type, "work_thread"),
          or(
            eq(communityChannel.creatorId, communityChannelMember.userId),
            and(
              sql`+${wtViewer.isBot} = 1`,
              eq(wtViewer.ownerUserId, communityChannel.creatorId),
              isNull(wtViewer.deletedAt),
              eq(wtBinding.isActive, true),
            ),
          ),
        ),
      )
    : or(eq(communityChannel.type, "dm"), eq(communityChannel.type, "group_dm"));

  return joined.where(
    and(
      eq(communityChannelMember.userId, userId),
      eq(communityChannelMember.relation, "access"),
      typePred,
    ),
  );
}

function buildParticipatingUnreadThreadsWithChannelQuery(
  db: Database,
  userId: string,
  opts?: { unarchivedOnly?: boolean; includeOpenerSeq?: boolean },
) {
  const openerMsg = alias(communityMessage, "unread_thread_opener_msg");
  const base = db
    .select({
      ...CHANNEL_COLUMNS,
      parentMessageSeq: opts?.includeOpenerSeq
        ? sql<number | null>`${openerMsg.seq}`.as("thread_parent_msg_seq")
        : sql<number | null>`NULL`.as("thread_parent_msg_seq"),
    })
    .from(accountChannelCursor)
    .crossJoin(communityChannel);
  const joined = opts?.includeOpenerSeq
    ? base.leftJoin(openerMsg, eq(openerMsg.id, communityChannel.parentMessageId))
    : base;
  return joined.where(
    and(
      eq(accountChannelCursor.accountId, userId),
      sql`${accountChannelCursor.participating} = 1`,
      sql`${accountChannelCursor.hasUnread} = 1`,
      eq(communityChannel.id, accountChannelCursor.channelId),
      eq(communityChannel.type, "thread"),
      ...(opts?.unarchivedOnly ? [eq(communityChannel.archived, 0)] : []),
    ),
  );
}

function buildUserNotificationSettingsQuery(db: Database, userId: string) {
  return db
    .select({
      serverId: communityNotificationSetting.serverId,
      channelId: communityNotificationSetting.channelId,
      level: communityNotificationSetting.level,
    })
    .from(communityNotificationSetting)
    .where(eq(communityNotificationSetting.userId, userId));
}

function hasPotentialUnread(row: {
  lastVisibleSeq: number | null;
  lastMessageAt?: string | null;
  messageCount?: number | null;
  cursorReadSeq: number | null;
  cursorFloorSeq?: number | null;
  cursorHasUnread?: number | null;
}): boolean {
  if (row.cursorHasUnread === 1) return true;
  const lastVisible = row.lastVisibleSeq ?? 0;
  const watermark = Math.max(row.cursorReadSeq ?? 0, row.cursorFloorSeq ?? 0);
  if (lastVisible > 0) return lastVisible > watermark;
  // Empty channels (lastVisibleSeq = 0, no lastMessageAt, messageCount = 0) are O(1) pruned.
  return row.lastMessageAt !== null || (row.messageCount ?? 0) > 0;
}

export function foldAccountDiscovery(
  userId: string,
  topLevelRows: ReadonlyArray<Awaited<ReturnType<typeof buildAccountTopLevelChannelsWithMetaQuery>>[number]>,
  memberRows: ReadonlyArray<{ channelId: string; relation: string; source?: string | null }>,
  homeRows: ReadonlyArray<Awaited<ReturnType<typeof buildAccountHomeChannelsWithCursorQuery>>[number]>,
  threadRows: ReadonlyArray<CommunityChannelRow & { parentMessageSeq?: number | null }>,
  settingRows: ReadonlyArray<{ serverId: string | null; channelId: string | null; level: string }>,
  blockedRows: ReadonlyArray<{ requesterId: string; addresseeId: string }> = [],
) {
  const blockedPeerIds = new Set(
    blockedRows.map((b) => (b.requesterId === userId ? b.addresseeId : b.requesterId)),
  );
  const { accessChannelIds, overrideByChannelId } = foldUserChannelAccessAndOverrides(memberRows);
  const accessMemberships = memberRows.flatMap((row) =>
    row.relation === "access"
      ? [{ channelId: row.channelId, userId, relation: "access" as const, source: row.source ?? "added" }]
      : [],
  );
  const visibleTopLevelChannels: VisibleTopLevelChannel[] = [];
  const privateTopLevelChannelIds = new Set<string>();
  const candidateTopLevelIds: string[] = [];
  const channelById = new Map<string, CommunityChannelRow>();
  const serverSummaryById = new Map<string, { id: string; name: string; discriminator: string }>();
  const byChannelId = new Map<string, NotificationLevelValue>();
  const byServerId = new Map<string, NotificationLevelValue>();
  const serverDefaultByServerId = new Map<string, NotificationLevelValue>();
  const channelDefaultByChannelId = new Map<string, NotificationLevelValue>();
  const viewerServerIdSet = new Set<string>();

  for (const s of settingRows) {
    const level = s.level as NotificationLevelValue;
    if (s.channelId) byChannelId.set(s.channelId, level);
    else if (s.serverId) byServerId.set(s.serverId, level);
  }

  for (const r of topLevelRows) {
    viewerServerIdSet.add(r.srvId);
    if (!serverSummaryById.has(r.srvId)) {
      serverSummaryById.set(r.srvId, { id: r.srvId, name: r.srvName, discriminator: r.srvDiscriminator });
      if (r.srvDefaultNotificationLevel === "mentions" || r.srvDefaultNotificationLevel === "all") {
        serverDefaultByServerId.set(r.srvId, r.srvDefaultNotificationLevel);
      }
    }
    if (!r.id) continue;
    if (isChannelDefaultNotificationLevel(r.defaultNotificationLevel)) {
      channelDefaultByChannelId.set(r.id, r.defaultNotificationLevel);
    }
    const permission = resolveViewerServerChannelPermission(
      r,
      userId,
      accessChannelIds,
      overrideByChannelId,
    );
    if (permission === "none") continue;
    channelById.set(r.id, r);
    if (r.categoryId !== null && r.categoryPrivate === 1) privateTopLevelChannelIds.add(r.id);
    visibleTopLevelChannels.push({
      id: r.id,
      name: r.name,
      type: r.type,
      serverId: r.serverId,
      parentChannelId: r.parentChannelId,
      archived: r.archived,
      permission,
    });
    if (r.archived === 0 && r.type !== "thread" && hasPotentialUnread(r)) {
      candidateTopLevelIds.push(r.id);
    }
  }

  const dmChannelIds: string[] = [];
  const candidateDmIds: string[] = [];
  const dmPeerByChannelId = new Map<
    string,
    {
      channelId: string;
      otherUserId: string;
      otherUserName: string;
      otherUserDiscriminator: string;
      otherUserImage: string | null;
      otherUserAvatarVersion: number;
      lastMessageAt: string;
    }
  >();
  const groupDmChannelIds: string[] = [];
  const candidateGroupDmIds: string[] = [];
  const workThreadChannelIds: string[] = [];
  const candidateWorkThreadIds: string[] = [];
  const blockedDmIds = new Set(
    homeRows
      .filter((r) => r.type === "dm" && r.peerUserId !== null && blockedPeerIds.has(r.peerUserId))
      .map((r) => r.id),
  );
  const seenHome = new Set<string>();

  for (const r of homeRows) {
    if (seenHome.has(r.id)) continue;
    if (r.type === "dm") {
      if (!r.peerUserId || r.peerDeletedAt !== null || blockedDmIds.has(r.id)) continue;
      dmChannelIds.push(r.id);
      dmPeerByChannelId.set(r.id, {
        channelId: r.id,
        otherUserId: r.peerUserId,
        otherUserName: r.peerName ?? "",
        otherUserDiscriminator: r.peerDiscriminator ?? "",
        otherUserImage: r.peerImage,
        otherUserAvatarVersion: r.peerAvatarVersion ?? 0,
        lastMessageAt: r.lastMessageAt ?? r.createdAt,
      });
      if (hasPotentialUnread(r)) candidateDmIds.push(r.id);
    } else if (r.type === "group_dm") {
      groupDmChannelIds.push(r.id);
      if (hasPotentialUnread(r)) candidateGroupDmIds.push(r.id);
    } else if (r.type === "work_thread") {
      workThreadChannelIds.push(r.id);
      if (r.archived === 0 && hasPotentialUnread(r)) candidateWorkThreadIds.push(r.id);
    } else {
      continue;
    }
    seenHome.add(r.id);
    channelById.set(r.id, r);
  }

  const visibleParentIdSet = new Set([
    ...visibleTopLevelChannels.map((c) => c.id),
    ...groupDmChannelIds,
  ]);
  const dmIdSet = new Set(dmChannelIds);
  const candidateServerThreads: ParticipatingCandidateThread[] = [];
  const candidateGroupDmThreads: ParticipatingCandidateThread[] = [];
  const candidateDmThreads: ParticipatingCandidateThread[] = [];
  const parentMessageSeqByThreadId = new Map<string, number>();
  for (const th of threadRows) {
    if (!th.parentChannelId) continue;
    const isDmThread = dmIdSet.has(th.parentChannelId);
    if (!isDmThread && !visibleParentIdSet.has(th.parentChannelId)) continue;
    channelById.set(th.id, th);
    if (typeof th.parentMessageSeq === "number" && th.parentMessageSeq > 0) {
      parentMessageSeqByThreadId.set(th.id, th.parentMessageSeq);
    }
    if (isDmThread) {
      candidateDmThreads.push(th);
    } else {
      (th.serverId !== null ? candidateServerThreads : candidateGroupDmThreads).push(th);
    }
  }

  const notificationSettings: NotificationSettingLookup = {
    byChannelId,
    byServerId,
    serverDefaultByServerId,
    channelDefaultByChannelId,
    viewerServerIds: [...viewerServerIdSet],
  };

  return {
    visibleTopLevelChannels,
    privateTopLevelChannelIds,
    accessMemberships,
    candidateTopLevelIds,
    dmChannelIds,
    candidateDmIds,
    dmPeerByChannelId,
    groupDmChannelIds,
    candidateGroupDmIds,
    workThreadChannelIds,
    candidateWorkThreadIds,
    candidateServerThreads,
    candidateGroupDmThreads,
    candidateDmThreads,
    parentMessageSeqByThreadId,
    channelById,
    serverSummaryById,
    notificationSettings,
  };
}

export function addAccountDiscoverySlots(
  plan: ReturnType<typeof createBatchPlan>,
  db: Database,
  userId: string,
  opts?: { includeWorkThreads?: boolean; includeFriendships?: boolean; includeThreadOpenerSeq?: boolean },
) {
  const topSlot = plan.add(buildAccountTopLevelChannelsWithMetaQuery(db, userId));
  const memSlot = plan.add(buildUserChannelAccessAndOverridesQuery(db, userId));
  const homeSlot = plan.add(
    buildAccountHomeChannelsWithCursorQuery(db, userId, {
      includeWorkThreads: opts?.includeWorkThreads,
    }),
  );
  const friendshipSlot = plan.addIf(
    opts?.includeFriendships === true,
    () => buildAccountFriendshipAttentionQuery(db, userId),
    [],
  );
  const blockedSlot = plan.addIf(
    opts?.includeFriendships !== true,
    () => buildAccountBlockedPeerIdsQuery(db, userId),
    [],
  );
  const threadSlot = plan.add(
    buildParticipatingUnreadThreadsWithChannelQuery(db, userId, {
      unarchivedOnly: true,
      includeOpenerSeq: opts?.includeThreadOpenerSeq === true,
    }),
  );
  const notifSlot = plan.add(buildUserNotificationSettingsQuery(db, userId));
  return (res: Awaited<ReturnType<typeof plan.execute>>) => {
    const rawFriendships = res.get(friendshipSlot);
    const blocked =
      opts?.includeFriendships === true
        ? rawFriendships.filter((r) => r.status === "blocked")
        : res.get(blockedSlot);
    return {
      rawFriendships,
      discovery: foldAccountDiscovery(
        userId,
        res.get(topSlot),
        res.get(memSlot),
        res.get(homeSlot),
        res.get(threadSlot),
        res.get(notifSlot),
        blocked,
      ),
    };
  };
}

export async function discoverVisibleTopLevelChannelsForUser(
  db: Database,
  userId: string,
  opts?: { serverIds?: readonly string[] },
): Promise<VisibleTopLevelChannel[]> {
  if (opts?.serverIds && opts.serverIds.length === 0) return [];
  const plan = createBatchPlan();
  const topSlot = plan.add(buildAccountTopLevelChannelsWithMetaQuery(db, userId, opts?.serverIds));
  const memSlot = plan.add(buildUserChannelAccessAndOverridesQuery(db, userId));
  const res = await plan.execute(db);
  return foldAccountDiscovery(userId, res.get(topSlot), res.get(memSlot), [], [], []).visibleTopLevelChannels;
}

export async function discoverVisibleChannelIdsForUser(
  db: Database,
  userId: string,
  opts?: { onlyParticipatingThreads?: boolean },
): Promise<string[]> {
  const topIds = (await discoverVisibleTopLevelChannelsForUser(db, userId)).map((c) => c.id);
  if (topIds.length === 0) return [];
  const childRows = opts?.onlyParticipatingThreads
    ? await db
        .select({ id: communityChannel.id })
        .from(communityChannelMember)
        .innerJoin(communityChannel, eq(communityChannel.id, communityChannelMember.channelId))
        .where(
          and(
            eq(communityChannelMember.userId, userId),
            eq(communityChannelMember.relation, "notify"),
            inArray(communityChannel.parentChannelId, jsonTextSet(db, topIds)),
          ),
        )
    : await db
        .select({ id: communityChannel.id })
        .from(communityChannel)
        .where(inArray(communityChannel.parentChannelId, jsonTextSet(db, topIds)));
  return [...topIds, ...childRows.map((c) => c.id)];
}

export async function discoverAccountAnchorScope(db: Database, userId: string) {
  const plan = createBatchPlan();
  const topSlot = plan.add(buildAccountTopLevelChannelsWithMetaQuery(db, userId));
  const memSlot = plan.add(buildUserChannelAccessAndOverridesQuery(db, userId));
  const homeSlot = plan.add(
    buildAccountHomeChannelsWithCursorQuery(db, userId, { includeWorkThreads: true }),
  );
  const blockedSlot = plan.add(buildAccountBlockedPeerIdsQuery(db, userId));
  const res = await plan.execute(db);
  const discovery = foldAccountDiscovery(
    userId,
    res.get(topSlot),
    res.get(memSlot),
    res.get(homeSlot),
    [],
    [],
    res.get(blockedSlot),
  );
  const dmAndGroupChannels = [
    ...discovery.dmChannelIds,
    ...discovery.groupDmChannelIds,
    ...discovery.workThreadChannelIds,
  ].flatMap((id) => {
    const ch = discovery.channelById.get(id);
    return ch
      ? [{ id: ch.id, name: ch.name, type: ch.type, serverId: null as null, parentChannelId: null as null }]
      : [];
  });
  return {
    topLevelServerChannels: discovery.visibleTopLevelChannels,
    dmAndGroupChannels,
    anchorChannelIds: [
      ...new Set([
        ...discovery.visibleTopLevelChannels.map((c) => c.id),
        ...dmAndGroupChannels.map((c) => c.id),
      ]),
    ],
  };
}
