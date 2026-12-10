import { and, asc, eq, exists, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  communityChannelMember,
  communityServerMember,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { jsonTextSet } from "../json-set";
import { escapeLikePattern } from "../../../lib/sql-like";
import type { CommunityRole } from "../../../lib/community-roles";
import {
  canManageServer,
  channelReach,
  isStoredChannelType,
} from "../../../lib/community-roles";
import {
  normalizeChannelBotAccessPolicy,
  type ChannelBotAccessPolicy,
} from "../../../lib/community-capabilities";
import {
  getChannelAnchorScope,
  getChannelScopeDescriptor,
  getChannelType,
  filterChannelReadableUserIds,
  getPrivateChannelAudienceUserIds,
  isCategoryPrivate,
  listChannelMemberUserIds,
  listPrivateAnchorAudienceUserIds,
} from "./channel";
import { listMemberUserIds } from "./member";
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
  botAccessPolicy?: string | null;
};

async function listRestrictedPublicScopeMemberUserIds(
  db: Database,
  serverId: string,
  anchorId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityServerMember.userId })
    .from(communityServerMember)
    .innerJoin(user, eq(user.id, communityServerMember.userId))
    .where(
      and(
        eq(communityServerMember.serverId, serverId),
        isNull(user.deletedAt),
        or(
          eq(user.isBot, false),
          exists(
            db
              .select({ id: communityChannelMember.id })
              .from(communityChannelMember)
              .where(
                and(
                  eq(communityChannelMember.channelId, anchorId),
                  eq(communityChannelMember.userId, communityServerMember.userId),
                  eq(communityChannelMember.relation, "access"),
                ),
              ),
          ),
        )!,
      ),
    );
  return rows.map((row) => row.userId);
}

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
    case "group-roster":
      return runQuery("dm-members", () => listChannelMemberUserIds(db, channelId));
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
): Promise<string[]> {
  if (preloadedChannel && preloadedChannel.id === channelId) {
    if (!isStoredChannelType(preloadedChannel.type)) return [];
    if (preloadedChannel.type === "dm" || preloadedChannel.type === "group_dm") {
      return runQuery("dm-members", () => listChannelMemberUserIds(db, channelId));
    }
    if (!preloadedChannel.serverId) {
      if (preloadedChannel.parentChannelId) {
        return runQuery("dm-members", () => listChannelMemberUserIds(db, preloadedChannel.parentChannelId!));
      }
      return [];
    }

    let isPrivate = false;
    let anchorId = preloadedChannel.id;
    let anchorCreatorId: string | null = preloadedChannel.creatorId;
    let anchorBotAccessPolicy: ChannelBotAccessPolicy = "all";
    if (preloadedChannel.parentChannelId) {
      anchorId = preloadedChannel.parentChannelId;
      const anchor = await runQuery(
        "scope-members",
        () => getChannelAnchorScope(db, preloadedChannel.parentChannelId!),
      );
      isPrivate = anchor?.isPrivate ?? false;
      anchorCreatorId = anchor?.creatorId ?? null;
      anchorBotAccessPolicy = anchor?.botAccessPolicy ?? "all";
    } else {
      anchorBotAccessPolicy = normalizeChannelBotAccessPolicy(preloadedChannel.botAccessPolicy);
      if (preloadedChannel.categoryId) {
        isPrivate = await runQuery(
          "scope-members",
          () => isCategoryPrivate(db, preloadedChannel.categoryId!),
        );
      }
    }

    if (!isPrivate) {
      if (anchorBotAccessPolicy !== "all") {
        return runQuery("scope-members", () =>
          listRestrictedPublicScopeMemberUserIds(db, preloadedChannel.serverId!, anchorId),
        );
      }
      return runQuery("scope-members", () => listMemberUserIds(db, preloadedChannel.serverId!));
    }
    const candidates = await runQuery(
      "scope-members",
      () => listPrivateAnchorAudienceUserIds(db, anchorId, anchorCreatorId),
    );
    if (candidates.length === 0) return [];
    return runQuery("readable-members", () => filterChannelReadableUserIds(db, channelId, candidates));
  }

  const scope = await runQuery("channel-type", () => getChannelScopeDescriptor(db, channelId));
  if (!scope || !isStoredChannelType(scope.type)) return [];
  if (scope.type === "dm" || scope.type === "group_dm") {
    return runQuery("dm-members", () => listChannelMemberUserIds(db, channelId));
  }
  if (!scope.serverId) {
    if (scope.parentChannelId) {
      return runQuery("dm-members", () => listChannelMemberUserIds(db, scope.parentChannelId!));
    }
    return [];
  }
  if (!scope.isPrivate) {
    if (scope.anchorBotAccessPolicy !== "all") {
      return runQuery("scope-members", () =>
        listRestrictedPublicScopeMemberUserIds(db, scope.serverId!, scope.anchorId),
      );
    }
    return runQuery("scope-members", () => listMemberUserIds(db, scope.serverId!));
  }
  const candidates = await runQuery(
    "scope-members",
    () => listPrivateAnchorAudienceUserIds(db, scope.anchorId, scope.anchorCreatorId),
  );
  if (candidates.length === 0) return [];
  return runQuery("readable-members", () => filterChannelReadableUserIds(db, channelId, candidates));
}

/**
 * The single source of truth for "who can access this scope." Consolidates the
 * public/private split for the ACCESS dimension:
 *
 *   - public / uncategorized channel/forum → every server member (unfiltered —
 *     matches `listMemberUserIds`, so a soft-deleted user is still in the set; a
 *     dead user simply has no live socket to receive a broadcast).
 *   - private-category channel/forum → the channel audience: explicit members ∪
 *     creator (delegates to `getPrivateChannelAudienceUserIds`, which climbs
 *     `parentChannelId` so a forum resolves its own roster like a text channel).
 *
 */
export async function resolveScopeMemberUserIds(
  db: Database,
  scopeId: string
): Promise<string[]> {
  const scope = await getChannelScopeDescriptor(db, scopeId);
  if (!scope) return [];

  const isGroup = scope.type === "group_dm" || (scope.serverId === null && scope.parentChannelId !== null);
  if (isGroup || scope.isPrivate) {
    return getPrivateChannelAudienceUserIds(db, scopeId);
  }
  if (!scope.serverId) return [];
  if (scope.anchorBotAccessPolicy !== "all") {
    return listRestrictedPublicScopeMemberUserIds(db, scope.serverId, scope.anchorId);
  }
  return listMemberUserIds(db, scope.serverId);
}

/**
 * Same resolution as `resolveScopeMemberUserIds`, tagged with each member's
 * server role and the reason they belong to the scope:
 *   - `admin`     — server owner/admin (always in every audience).
 *   - `explicit`  — an explicitly added private-channel member, anchor creator,
 *                   or an explicitly added bot on a restricted public channel.
 *   - `inherited` — a plain server member of a public/uncategorized channel.
 */
export async function resolveScopeMembers(
  db: Database,
  scopeId: string,
  opts?: { limit?: number; cursor?: string; q?: string }
): Promise<ScopeMember[]> {
  const scope = await getChannelScopeDescriptor(db, scopeId);
  if (!scope || !scope.serverId) return [];
  const serverId = scope.serverId;
  const isPrivate = scope.isPrivate;
  const queryText = opts?.q?.trim();

  if (!isPrivate) {
    if (scope.anchorBotAccessPolicy !== "all") {
      const conditions = [
        eq(communityServerMember.serverId, serverId),
        isNull(user.deletedAt),
        or(eq(user.isBot, false), isNotNull(communityChannelMember.id))!,
      ];
      if (queryText) {
        const pattern = `${escapeLikePattern(queryText)}%`;
        conditions.push(
          or(
            sql`${user.name} LIKE ${pattern} ESCAPE '\\'`,
            sql`${user.email} LIKE ${pattern} ESCAPE '\\'`,
          )!,
        );
      }
      if (opts?.cursor) {
        conditions.push(gt(communityServerMember.userId, opts.cursor));
      }
      const restrictedQuery = db
        .select({
          userId: communityServerMember.userId,
          role: communityServerMember.role,
          userIsBot: user.isBot,
        })
        .from(communityServerMember)
        .innerJoin(user, eq(user.id, communityServerMember.userId))
        .leftJoin(
          communityChannelMember,
          and(
            eq(communityChannelMember.channelId, scope.anchorId),
            eq(communityChannelMember.userId, communityServerMember.userId),
            eq(communityChannelMember.relation, "access"),
          ),
        )
        .where(and(...conditions))
        .orderBy(asc(communityServerMember.userId));
      const rows = opts?.limit !== undefined ? await restrictedQuery.limit(opts.limit) : await restrictedQuery;
      return rows.map((r) => {
        const role = (r.role as CommunityRole) ?? "member";
        return {
          userId: r.userId,
          role,
          source: r.userIsBot ? "explicit" : (canManageServer(role) ? "admin" : "inherited"),
        };
      });
    }
    if (queryText) {
      const pattern = `${escapeLikePattern(queryText)}%`;
      const conditions = [
        eq(communityServerMember.serverId, serverId),
        isNull(user.deletedAt),
        or(
          sql`${user.name} LIKE ${pattern} ESCAPE '\\'`,
          sql`${user.email} LIKE ${pattern} ESCAPE '\\'`,
        )!,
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
    const conditions = [eq(communityServerMember.serverId, serverId)];
    if (opts?.cursor) {
      conditions.push(gt(communityServerMember.userId, opts.cursor));
    }
    const baseQuery = db
      .select({ userId: communityServerMember.userId, role: communityServerMember.role })
      .from(communityServerMember)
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

  const anchorId = scope.anchorId;
  const explicit = new Set<string>(await listChannelMemberUserIds(db, anchorId));
  const anchorCreatorId = scope.anchorCreatorId;
  if (anchorCreatorId) explicit.add(anchorCreatorId);

  let userIds = [...explicit];
  if (userIds.length === 0) return [];
  if (queryText) {
    const pattern = `${escapeLikePattern(queryText)}%`;
    const conditions = [
      eq(communityServerMember.serverId, serverId),
      inArray(communityServerMember.userId, jsonTextSet(db, userIds)),
      isNull(user.deletedAt),
      or(
        sql`${user.name} LIKE ${pattern} ESCAPE '\\'`,
        sql`${user.email} LIKE ${pattern} ESCAPE '\\'`,
      )!,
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

  if (opts?.cursor !== undefined || opts?.limit !== undefined) {
    userIds.sort();
    if (opts.cursor !== undefined) {
      const cursor = opts.cursor;
      userIds = userIds.filter((id) => id > cursor);
    }
    if (opts.limit !== undefined) {
      userIds = userIds.slice(0, opts.limit);
    }
  }
  if (userIds.length === 0) return [];

  const roleRows = await db
    .select({ userId: communityServerMember.userId, role: communityServerMember.role })
    .from(communityServerMember)
    .where(and(
      eq(communityServerMember.serverId, serverId),
      inArray(communityServerMember.userId, jsonTextSet(db, userIds)),
    ));
  const roleByUser = new Map<string, CommunityRole>();
  for (const r of roleRows) roleByUser.set(r.userId, r.role as CommunityRole);

  return userIds.map((userId) => ({
    userId,
    role: roleByUser.get(userId) ?? "member",
    source: "explicit",
  }));
}
