import { aliasedTable, and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  communityCategory,
  communityChannel,
  communityServerMember,
} from "../../community-schema";
import { communityBotBinding, communityMachine } from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runChunkedBatchDynamic } from "../../batch";
import { PRESENCE_MEMBER_CAP } from "../../../constants/community";
import { isPresenceOnline } from "../../../lib/status";
import { jsonTextSet } from "../json-set";
import { escapeLikePattern } from "../../../lib/sql-like";
import type { CommunityRole } from "../../../lib/community-roles";
import {
  canManageServer,
  channelReach,
  isStoredChannelType,
} from "../../../lib/community-roles";
import {
  buildFilterChannelReadableUserIdsQuery,
  buildListChannelMemberUserIdsQuery,
  getChannelScopeDescriptor,
  getChannelScopeDescriptors,
  getChannelType,
  filterChannelReadableUserIds,
  isChannelPrivate,
  listChannelMemberUserIds,
  listPrivateAnchorAudienceUserIds,
  listReadableServerChannelMemberUserIds,
} from "./channel";
import { buildListReadableServerChannelMemberUserIdsQuery } from "./channel-posters";
import { buildListReadableDmMemberPairsQuery, listReadableDmMemberUserIds } from "./dm";
import { listThreadParticipantUserIds } from "./thread";

// Why a user is in the resolved set. Lets callers distinguish an explicitly
// added private-channel member from an inherited public-channel member or a
// server admin who sees everything.
export type MemberSource = "explicit" | "inherited" | "admin";

export type ScopeMember = {
  userId: string;
  role: CommunityRole;
  source: MemberSource;
};

export type ChannelRecipientQueryPhase =
  | "channel-type"
  | "thread-participants"
  | "dm-members"
  | "scope-members"
  | "readable-members";

export type ChannelRecipientQueryRunner = <T>(
  phase: ChannelRecipientQueryPhase,
  query: () => Promise<T>,
) => Promise<T>;

const runChannelRecipientQuery: ChannelRecipientQueryRunner = (_phase, query) => query();

export type PreloadedChannelScope = {
  id: string;
  type: string;
  serverId: string | null;
  categoryId: string | null;
  parentChannelId: string | null;
  creatorId: string | null;
  botDefaultPermission?: string | null;
  isPrivate?: boolean;
  anchorScope?: {
    isPrivate: boolean;
    creatorId: string | null;
    botDefaultPermission: string | null;
  };
};

export async function resolveChannelNotificationRecipientUserIds(
  db: Database,
  channelId: string,
  runQuery: ChannelRecipientQueryRunner = runChannelRecipientQuery,
  preloadedChannel?: PreloadedChannelScope,
): Promise<string[]> {
  const type = preloadedChannel && preloadedChannel.id === channelId
    ? preloadedChannel.type
    : await runQuery("channel-type", () => getChannelType(db, channelId));
  const reach = isStoredChannelType(type) ? channelReach(type) : "server-or-roster";
  switch (reach) {
    case "participant-set":
      return runQuery("thread-participants", () => listThreadParticipantUserIds(db, channelId));
    case "dm-pair":
      return runQuery("dm-members", () => listReadableDmMemberUserIds(db, channelId));
    case "group-roster": {
      const memberIds = await runQuery("dm-members", () => listChannelMemberUserIds(db, channelId));
      if (type !== "work_thread") return memberIds;
      const creatorId = preloadedChannel && preloadedChannel.id === channelId
        ? preloadedChannel.creatorId
        : (await runQuery("channel-type", () => getChannelScopeDescriptor(db, channelId)))?.anchorCreatorId ?? null;
      return creatorId && !memberIds.includes(creatorId) ? [...memberIds, creatorId] : memberIds;
    }
    case "server-or-roster":
      return runQuery(
        "scope-members",
        () => resolveScopeMemberUserIds(db, channelId),
      );
    default: {
      const _never: never = reach;
      return _never;
    }
  }
}

export async function resolveChannelContentRecipientUserIds(
  db: Database,
  channelId: string,
  runQuery: ChannelRecipientQueryRunner = runChannelRecipientQuery,
  preloadedChannel?: PreloadedChannelScope,
  opts?: { forPresenceRoster?: boolean },
): Promise<string[]> {
  const filterOpts = opts?.forPresenceRoster ? { includeUnattendedPrivateBots: true } : undefined;
  let scope: {
    type: string | null;
    serverId: string | null;
    parentChannelId: string | null;
    anchorId: string;
    anchorCreatorId: string | null;
    anchorBotDefaultPermission: string | null | undefined;
    isPrivate: boolean;
  } | null = null;

  if (preloadedChannel && preloadedChannel.id === channelId) {
    if (Boolean(preloadedChannel.serverId) && Boolean(preloadedChannel.parentChannelId) && !preloadedChannel.anchorScope) {
      scope = await runQuery("scope-members", () => getChannelScopeDescriptor(db, channelId));
    } else {
      const anchor = preloadedChannel.parentChannelId ? preloadedChannel.anchorScope : undefined;
      let isPrivate = anchor ? anchor.isPrivate : preloadedChannel.isPrivate;
      if (isPrivate === undefined) {
        if (!preloadedChannel.serverId || !preloadedChannel.categoryId) isPrivate = false;
        else {
          const [cat] = await runQuery("scope-members", () =>
            db
              .select({ private: communityCategory.private })
              .from(communityCategory)
              .where(eq(communityCategory.id, preloadedChannel.categoryId!))
              .limit(1),
          );
          isPrivate = Boolean(cat?.private);
        }
      }
      scope = {
        type: preloadedChannel.type,
        serverId: preloadedChannel.serverId,
        parentChannelId: preloadedChannel.parentChannelId,
        anchorId: preloadedChannel.parentChannelId ?? preloadedChannel.id,
        anchorCreatorId: anchor ? anchor.creatorId : preloadedChannel.creatorId,
        anchorBotDefaultPermission: anchor ? (anchor.botDefaultPermission ?? "write") : preloadedChannel.botDefaultPermission,
        isPrivate,
      };
    }
  } else {
    scope = await runQuery("channel-type", () => getChannelScopeDescriptor(db, channelId));
  }

  if (!scope || !isStoredChannelType(scope.type)) return [];
  if (scope.type === "dm") {
    return runQuery("dm-members", () => listReadableDmMemberUserIds(db, channelId));
  }
  if (scope.type === "group_dm") {
    return runQuery("dm-members", () => listChannelMemberUserIds(db, channelId));
  }
  if (scope.type === "work_thread") {
    const memberIds = await runQuery("dm-members", () => listChannelMemberUserIds(db, channelId));
    return scope.anchorCreatorId && !memberIds.includes(scope.anchorCreatorId)
      ? [...memberIds, scope.anchorCreatorId]
      : memberIds;
  }
  if (!scope.serverId) {
    return scope.parentChannelId
      ? runQuery("dm-members", () => listChannelMemberUserIds(db, scope.parentChannelId!))
      : [];
  }
  if (!scope.isPrivate) {
    return runQuery("scope-members", () =>
      listReadableServerChannelMemberUserIds(db, scope.serverId!, scope.anchorId, scope.anchorBotDefaultPermission),
    );
  }
  const candidates = await runQuery("scope-members", () =>
    listPrivateAnchorAudienceUserIds(db, scope.anchorId, scope.anchorCreatorId),
  );
  if (candidates.length === 0) return [];
  return runQuery("readable-members", () => filterChannelReadableUserIds(db, channelId, candidates, filterOpts));
}

/**
 * Batched multi-channel union of `resolveChannelContentRecipientUserIds`:
 * resolves scopes in 1 SQL query and runs the canonical single-channel audience
 * & private-channel filter builders in chunked-50 `db.batch()` waves (100% SSOT ACL).
 */
export async function resolveChannelsContentRecipientUserIdsBatch(
  db: Database,
  channelIds: readonly string[],
  opts?: { forPresenceRoster?: boolean },
): Promise<string[]> {
  const uniqueIds = [...new Set(channelIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return [];
  if (uniqueIds.length === 1) {
    return resolveChannelContentRecipientUserIds(db, uniqueIds[0]!, runChannelRecipientQuery, undefined, opts);
  }

  const scopes = await getChannelScopeDescriptors(db, uniqueIds);
  const recipients = new Set<string>();
  type WaveTask = { kind: "dm" | "users" | "priv_access"; anchorId?: string; query: BatchItem<"sqlite"> };
  const waveTaskMap = new Map<string, WaveTask>();
  const privateByAnchor = new Map<string, { id: string; anchorId: string; anchorCreatorId: string | null }>();

  for (const scope of scopes) {
    if (!isStoredChannelType(scope.type)) continue;
    if (scope.type === "dm") {
      const k = `dm:${scope.id}`;
      if (!waveTaskMap.has(k)) {
        waveTaskMap.set(k, { kind: "dm", query: buildListReadableDmMemberPairsQuery(db, scope.id) });
      }
    } else if (scope.type === "group_dm" || scope.type === "work_thread") {
      const k = `u:${scope.id}`;
      if (!waveTaskMap.has(k)) {
        waveTaskMap.set(k, { kind: "users", query: buildListChannelMemberUserIdsQuery(db, scope.id) });
      }
      if (scope.type === "work_thread" && scope.anchorCreatorId) recipients.add(scope.anchorCreatorId);
    } else if (!scope.serverId) {
      const pid = scope.parentChannelId;
      if (pid && !waveTaskMap.has(`u:${pid}`)) {
        waveTaskMap.set(`u:${pid}`, { kind: "users", query: buildListChannelMemberUserIdsQuery(db, pid) });
      }
    } else if (!scope.isPrivate) {
      const k = `pub:${scope.serverId}:${scope.anchorId}:${scope.anchorBotDefaultPermission}`;
      if (!waveTaskMap.has(k)) {
        waveTaskMap.set(k, {
          kind: "users",
          query: buildListReadableServerChannelMemberUserIdsQuery(
            db,
            scope.serverId,
            scope.anchorId,
            scope.anchorBotDefaultPermission,
          ),
        });
      }
    } else {
      if (!privateByAnchor.has(scope.anchorId)) {
        privateByAnchor.set(scope.anchorId, {
          id: scope.id,
          anchorId: scope.anchorId,
          anchorCreatorId: scope.anchorCreatorId,
        });
      }
      const k = `priv:${scope.anchorId}`;
      if (!waveTaskMap.has(k)) {
        waveTaskMap.set(k, {
          kind: "priv_access",
          anchorId: scope.anchorId,
          query: buildListChannelMemberUserIdsQuery(db, scope.anchorId),
        });
      }
    }
  }

  const waveTasks = [...waveTaskMap.values()];
  const accessByPrivateAnchor = new Map<string, string[]>();
  if (waveTasks.length > 0) {
    const waveResults = await runChunkedBatchDynamic(db, waveTasks.map((t) => t.query));
    for (let i = 0; i < waveTasks.length; i += 1) {
      const task = waveTasks[i]!;
      const rows = (waveResults[i] ?? []) as Array<Record<string, unknown>>;
      if (task.kind === "dm") {
        const pair = rows[0] as
          | { userA: string; userB: string; blockOutId: string | null; blockInId: string | null }
          | undefined;
        if (pair && pair.blockOutId === null && pair.blockInId === null) {
          recipients.add(pair.userA);
          recipients.add(pair.userB);
        }
      } else if (task.kind === "users") {
        for (const row of rows as Array<{ userId: string }>) recipients.add(row.userId);
      } else if (task.anchorId) {
        accessByPrivateAnchor.set(task.anchorId, (rows as Array<{ userId: string }>).map((r) => r.userId));
      }
    }
  }

  if (privateByAnchor.size > 0) {
    const filterOpts = opts?.forPresenceRoster ? { includeUnattendedPrivateBots: true } : undefined;
    const filterQueries: BatchItem<"sqlite">[] = [];
    for (const scope of privateByAnchor.values()) {
      const cands = new Set<string>(accessByPrivateAnchor.get(scope.anchorId) ?? []);
      if (scope.anchorCreatorId) cands.add(scope.anchorCreatorId);
      const remaining = [...cands].filter((uid) => !recipients.has(uid));
      if (remaining.length > 0) {
        filterQueries.push(buildFilterChannelReadableUserIdsQuery(db, scope.id, remaining, filterOpts));
      }
    }
    const filtered = (await runChunkedBatchDynamic(db, filterQueries)) as Array<Array<{ userId: string }>>;
    for (const rows of filtered) {
      for (const row of rows) recipients.add(row.userId);
    }
  }

  return [...recipients];
}

export async function resolveScopeMemberUserIds(
  db: Database,
  scopeId: string
): Promise<string[]> {
  const scope = await getChannelScopeDescriptor(db, scopeId);
  if (!scope || !scope.serverId) return [];

  if (scope.isPrivate) {
    const candidates = await listPrivateAnchorAudienceUserIds(db, scope.anchorId, scope.anchorCreatorId);
    if (candidates.length === 0) return [];
    return filterChannelReadableUserIds(db, scopeId, candidates);
  }
  return listReadableServerChannelMemberUserIds(
    db,
    scope.serverId,
    scope.anchorId,
    scope.anchorBotDefaultPermission,
  );
}

/**
 * Same resolution as `resolveScopeMemberUserIds`, tagged with each member's
 * server role and the reason they belong to the scope:
 *   - `admin`     — server owner/admin (always in every audience).
 *   - `explicit`  — an explicitly added private-channel member or the anchor
 *                   creator.
 *   - `inherited` — a plain server member of a public/uncategorized channel.
 */
export async function resolveScopeMembers(
  db: Database,
  scopeId: string,
  opts?: { limit?: number; cursor?: string; q?: string }
): Promise<ScopeMember[]> {
  const target = await db
    .select({
      id: communityChannel.id,
      serverId: communityChannel.serverId,
      creatorId: communityChannel.creatorId,
      parentChannelId: communityChannel.parentChannelId,
    })
    .from(communityChannel)
    .where(eq(communityChannel.id, scopeId))
    .limit(1);
  if (target.length === 0) return [];
  const serverId = target[0]!.serverId;
  const isPrivate = await isChannelPrivate(db, scopeId);
  const queryText = opts?.q?.trim();

  if (!isPrivate) {
    if (queryText) {
      const pattern = `${escapeLikePattern(queryText)}%`;
      const conditions = [
        eq(communityServerMember.serverId, serverId),
        isNull(user.deletedAt),
        sql`${user.name} LIKE ${pattern} ESCAPE '\\'`,
      ];
      if (opts?.cursor) {
        conditions.push(gt(communityServerMember.userId, opts.cursor));
      }
      const searchQuery = db
        .select({ userId: communityServerMember.userId, role: communityServerMember.role })
        .from(communityServerMember)
        .innerJoin(user, eq(user.id, communityServerMember.userId))
        .where(and(...conditions))
        .orderBy(asc(communityServerMember.userId));
      const rows = opts?.limit !== undefined ? await searchQuery.limit(opts.limit) : await searchQuery;
      return rows.map((r) => {
        const role = (r.role as CommunityRole) ?? "member";
        return {
          userId: r.userId,
          role,
          source: canManageServer(role) ? "admin" : "inherited",
        };
      });
    }
    const conditions = [eq(communityServerMember.serverId, serverId), isNull(user.deletedAt)];
    if (opts?.cursor) {
      conditions.push(gt(communityServerMember.userId, opts.cursor));
    }
    const baseQuery = db
      .select({ userId: communityServerMember.userId, role: communityServerMember.role })
      .from(communityServerMember)
      .innerJoin(user, eq(user.id, communityServerMember.userId))
      .where(and(...conditions))
      .orderBy(asc(communityServerMember.userId));
    const rows = opts?.limit !== undefined ? await baseQuery.limit(opts.limit) : await baseQuery;
    return rows.map((r) => {
      const role = (r.role as CommunityRole) ?? "member";
      return {
        userId: r.userId,
        role,
        source: canManageServer(role) ? "admin" : "inherited",
      };
    });
  }

  const anchorId = target[0]!.parentChannelId ?? target[0]!.id;
  const explicit = new Set<string>(await listChannelMemberUserIds(db, anchorId));
  const anchorCreatorId =
    anchorId === target[0]!.id
      ? target[0]!.creatorId
      : (await db
          .select({ creatorId: communityChannel.creatorId })
          .from(communityChannel)
          .where(eq(communityChannel.id, anchorId))
          .limit(1))[0]?.creatorId;
  if (anchorCreatorId) explicit.add(anchorCreatorId);

  const userIds = [...explicit];
  if (userIds.length === 0) return [];
  if (queryText) {
    const pattern = `${escapeLikePattern(queryText)}%`;
    const conditions = [
      eq(communityServerMember.serverId, serverId),
      inArray(communityServerMember.userId, jsonTextSet(db, userIds)),
      isNull(user.deletedAt),
      sql`${user.name} LIKE ${pattern} ESCAPE '\\'`,
    ];
    if (opts?.cursor) {
      conditions.push(gt(communityServerMember.userId, opts.cursor));
    }
    const searchQuery = db
      .select({ userId: communityServerMember.userId, role: communityServerMember.role })
      .from(communityServerMember)
      .innerJoin(user, eq(user.id, communityServerMember.userId))
      .where(and(...conditions))
      .orderBy(asc(communityServerMember.userId));
    const matchedRows = opts?.limit !== undefined ? await searchQuery.limit(opts.limit) : await searchQuery;
    return matchedRows.map((r) => ({
      userId: r.userId,
      role: (r.role as CommunityRole) ?? "member",
      source: "explicit",
    }));
  }

  const roleQuery = db
    .select({ userId: user.id, role: communityServerMember.role })
    .from(user)
    .leftJoin(
      communityServerMember,
      and(
        eq(communityServerMember.serverId, serverId),
        eq(communityServerMember.userId, user.id),
      ),
    )
    .where(and(
      inArray(user.id, jsonTextSet(db, userIds)),
      isNull(user.deletedAt),
      ...(opts?.cursor !== undefined ? [gt(user.id, opts.cursor)] : []),
    ))
    .orderBy(asc(user.id));
  const roleRows = opts?.limit !== undefined ? await roleQuery.limit(opts.limit) : await roleQuery;

  return roleRows.map((r) => ({
    userId: r.userId,
    role: (r.role as CommunityRole) ?? "member",
    source: "explicit",
  }));
}

export type ServerPresenceRoster = {
  humanUserIds: string[];
  onlineBotUserIds: string[];
  offlineBotUserIds: string[];
  truncated: boolean;
};

/**
 * Scope-first single-query server presence roster for `GET /servers/[id]/presence`.
 *
 * Drives from `caller_membership` via covering unique index
 * `uq_server_member_server_user(server_id, user_id)` FIRST so non-members halt
 * with 0 member rows read and receive `null` (-> 403). For authorized members
 * (who are guaranteed to have >= 1 member row in the server), returns at most
 * `cap` member IDs split into human IDs (checked against `room:server:<id>`)
 * and D1-authoritative bot online/offline IDs in one D1 round trip.
 */
export async function getServerPresenceRoster(
  db: Database,
  serverId: string,
  callerUserId: string,
  cap = PRESENCE_MEMBER_CAP,
): Promise<ServerPresenceRoster | null> {
  const callerMembership = aliasedTable(communityServerMember, "caller_membership");
  type PresenceRosterRow = {
    userId: string;
    isBot: boolean | null;
    deletedAt: string | null;
    botBindingIsActive: boolean | null;
    machineStatus: string | null;
  };
  // Drive from `caller_membership` via covering unique index
  // `(server_id, user_id)` FIRST so non-member probes halt immediately with
  // 0 member rows read (rather than scanning all N members via EXISTS).
  const rows = (await db
    .select({
      userId: communityServerMember.userId,
      isBot: user.isBot,
      deletedAt: user.deletedAt,
      botBindingIsActive: communityBotBinding.isActive,
      machineStatus: communityMachine.status,
    })
    .from(callerMembership)
    .innerJoin(
      communityServerMember,
      eq(communityServerMember.serverId, callerMembership.serverId),
    )
    .innerJoin(user, eq(user.id, communityServerMember.userId))
    .leftJoin(
      communityBotBinding,
      and(
        eq(communityBotBinding.userId, communityServerMember.userId),
        eq(communityBotBinding.isActive, true),
      ),
    )
    .leftJoin(
      communityMachine,
      eq(communityMachine.id, communityBotBinding.machineId),
    )
    .where(
      and(
        eq(callerMembership.serverId, serverId),
        eq(callerMembership.userId, callerUserId),
        isNull(user.deletedAt),
      ),
    )
    .limit(cap + 1)) as PresenceRosterRow[];

  if (rows.length === 0) return null;

  const truncated = rows.length > cap;
  const capped = truncated ? rows.slice(0, cap) : rows;
  const humanUserIds: string[] = [];
  const onlineBotUserIds: string[] = [];
  const offlineBotUserIds: string[] = [];

  for (const row of capped) {
    if (row.deletedAt !== null) continue;
    if (row.isBot) {
      if (
        row.botBindingIsActive === true
        && row.machineStatus !== null
        && isPresenceOnline(row.machineStatus)
      ) {
        onlineBotUserIds.push(row.userId);
      } else {
        offlineBotUserIds.push(row.userId);
      }
    } else {
      humanUserIds.push(row.userId);
    }
  }

  return { humanUserIds, onlineBotUserIds, offlineBotUserIds, truncated };
}
