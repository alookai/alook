import {
  isHiddenServerBotRow,
  projectCommunityResourceProfile,
  type ActorVisibilityScope,
} from "../../../community/actor-egress";
import { D1_MAX_IN_PARAMS, queryInChunks } from "../chunk";
import { jsonTextSet } from "../json-set";
import { createServerBotVisibilityJoinPlan } from "./channel-readable-sql";
import { buildListMemberServerIdsQuery } from "./member";
import { runBatch } from "../../batch";
import { aliasedTable, sql, and, inArray, eq, isNotNull, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { communityBotBinding } from "../../community-machine-schema";
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityServerMember,
  communityUserProfile,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { normalizeAccessMode } from "../../../lib/community-capabilities";
import { formatHandle } from "../../../lib/discriminator";

export type BotMaskCandidate = {
  id: string;
  isBot?: boolean | null;
  ownerUserId?: string | null;
};

export type BotMaskOptions = {
  serverId?: string | null;
  alwaysHideNonFriends?: boolean;
  revealToOwner?: boolean;
  preloadedViewerServerIds?: readonly string[];
};

export function visibilityScopeKey(scope: Exclude<ActorVisibilityScope, { kind: "server" }>): string {
  if (scope.kind === "broadcast_server") return `broadcast_server:${scope.serverId}`;
  if (scope.kind === "broadcast_group_dm") return "broadcast_group_dm";
  if (scope.kind === "owner_self") return `owner_self:${scope.ownerUserId}`;
  if (scope.kind === "viewer") {
    const pre = scope.preloadedViewerServerIds === undefined ? "*" : scope.preloadedViewerServerIds.join(",");
    return `viewer:${scope.viewerId}:${scope.alwaysHideNonFriends ? 1 : 0}:${pre}`;
  }
  return `${scope.kind}:${scope.viewerId}`;
}

export async function resolveHiddenBotIds(
  db: Database,
  scope: ActorVisibilityScope,
  candidates: readonly BotMaskCandidate[],
): Promise<Set<string>> {
  if (scope.kind === "owner_self") {
    const allowedOwner = scope.ownerUserId;
    return new Set(
      candidates
        .filter((c) => c.isBot === true && c.id !== allowedOwner && c.ownerUserId !== allowedOwner)
        .map((c) => c.id),
    );
  }
  if (scope.kind === "broadcast_group_dm") {
    return new Set(candidates.filter((c) => c.isBot === true).map((c) => c.id));
  }
  if (scope.kind === "broadcast_server") {
    return resolveHiddenBotIdsInServer(db, scope.serverId, candidates);
  }
  if (scope.kind === "server") {
    const filtered = scope.revealToOwner && scope.viewerId
      ? candidates.filter((c) => c.id !== scope.viewerId && c.ownerUserId !== scope.viewerId)
      : candidates;
    return resolveHiddenBotIdsInServer(db, scope.serverId, filtered);
  }
  return resolveHiddenBotIdsForViewer(db, scope.viewerId, candidates, {
    alwaysHideNonFriends: scope.kind !== "viewer" || scope.alwaysHideNonFriends,
    preloadedViewerServerIds: scope.kind === "viewer" ? scope.preloadedViewerServerIds : undefined,
  });
}

/**
 * Uniform per-server bot masking: inside `serverId`, a bot is hidden for
 * EVERYONE (non-friends, friends, admins, owner) unless its own
 * `community_server_member` row in `serverId` has `hide_my_bots = 0`.
 */
export async function resolveHiddenBotIdsInServer(
  db: Database,
  serverId: string,
  candidates: readonly BotMaskCandidate[],
): Promise<Set<string>> {
  const hidden = new Set<string>();
  const botIds = [...new Set(candidates.filter((c) => c.isBot === true).map((c) => c.id))];
  if (botIds.length === 0) return hidden;

  const botUser = alias(user, "hmb_srv_bot_user");
  const ownerUser = alias(user, "hmb_srv_owner_user");
  const ownerMember = alias(communityServerMember, "hmb_srv_owner_member");
  const memberRows = await db
    .select({
      userId: communityServerMember.userId,
      ownerUserId: botUser.ownerUserId,
    })
    .from(communityServerMember)
    .innerJoin(botUser, eq(botUser.id, communityServerMember.userId))
    .innerJoin(
      ownerUser,
      and(eq(ownerUser.id, botUser.ownerUserId), isNull(ownerUser.deletedAt)),
    )
    .innerJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerMember.serverId),
        eq(ownerMember.userId, botUser.ownerUserId),
      ),
    )
    .where(
      and(
        eq(communityServerMember.serverId, serverId),
        inArray(communityServerMember.userId, jsonTextSet(db, botIds)),
        eq(communityServerMember.hideMyBots, false),
      ),
    );
  const visibleBotIds = new Set(
    memberRows
      .filter((row) => Boolean(row.ownerUserId) && row.ownerUserId !== row.userId)
      .map((row) => row.userId),
  );
  for (const botId of botIds) {
    if (!visibleBotIds.has(botId)) hidden.add(botId);
  }
  return hidden;
}

/**
 * Multi-server visibility lookup for a single bot: returns the subset of
 * `serverIds` where `bot` is hidden (`bot_member.hide_my_bots !== 0` or owner absent).
 */
export async function resolveHiddenBotServerIds(
  db: Database,
  serverIds: readonly string[],
  bot: BotMaskCandidate,
): Promise<Set<string>> {
  const uniqueServerIds = [...new Set(serverIds.filter((id) => id.length > 0))];
  const hidden = new Set<string>();
  if (uniqueServerIds.length === 0 || bot.isBot !== true) return hidden;
  const botUser = alias(user, "hmb_multi_bot_user");
  const ownerUser = alias(user, "hmb_multi_owner_user");
  const ownerMember = alias(communityServerMember, "hmb_multi_owner_member");
  const rows = await db
    .select({
      serverId: communityServerMember.serverId,
      ownerUserId: botUser.ownerUserId,
    })
    .from(communityServerMember)
    .innerJoin(botUser, eq(botUser.id, communityServerMember.userId))
    .innerJoin(
      ownerUser,
      and(eq(ownerUser.id, botUser.ownerUserId), isNull(ownerUser.deletedAt)),
    )
    .innerJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityServerMember.serverId),
        eq(ownerMember.userId, botUser.ownerUserId),
      ),
    )
    .where(
      and(
        uniqueServerIds.length === 1
          ? eq(communityServerMember.serverId, uniqueServerIds[0]!)
          : inArray(communityServerMember.serverId, jsonTextSet(db, uniqueServerIds)),
        eq(communityServerMember.userId, bot.id),
        eq(communityServerMember.hideMyBots, false),
      ),
    );
  const visibleServerIds = new Set(
    rows
      .filter((row) => Boolean(row.ownerUserId) && row.ownerUserId !== bot.id)
      .map((row) => row.serverId),
  );
  for (const sid of uniqueServerIds) {
    if (!visibleServerIds.has(sid)) hidden.add(sid);
  }
  return hidden;
}

/**
 * Viewer-aware bot masking for profiles, avatars, pending friend lists, and
 * cross-server bundles.
 */
export async function resolveHiddenBotIdsForViewer(
  db: Database,
  viewerId: string,
  candidates: readonly BotMaskCandidate[],
  opts?: BotMaskOptions,
): Promise<Set<string>> {
  if (opts?.serverId) {
    const filtered = opts.revealToOwner
      ? candidates.filter((c) => c.id !== viewerId && c.ownerUserId !== viewerId)
      : candidates;
    return resolveHiddenBotIdsInServer(db, opts.serverId, filtered);
  }

  const hidden = new Set<string>();
  const otherBots = new Map<string, { id: string; ownerUserId: string | null }>();
  for (const c of candidates) {
    if (c.isBot === true && c.id !== viewerId && c.ownerUserId !== viewerId) {
      otherBots.set(c.id, { id: c.id, ownerUserId: c.ownerUserId ?? null });
    }
  }
  if (otherBots.size === 0) return hidden;

  const otherBotIds = [...otherBots.keys()];
  const reqQuery = db
    .select({ peerId: communityFriendship.addresseeId })
    .from(communityFriendship)
    .where(and(
      eq(communityFriendship.requesterId, viewerId),
      eq(communityFriendship.status, "accepted"),
      inArray(communityFriendship.addresseeId, jsonTextSet(db, otherBotIds)),
    ));
  const addrQuery = db
    .select({ peerId: communityFriendship.requesterId })
    .from(communityFriendship)
    .where(and(
      eq(communityFriendship.addresseeId, viewerId),
      eq(communityFriendship.status, "accepted"),
      inArray(communityFriendship.requesterId, jsonTextSet(db, otherBotIds)),
    ));
  const preloadedServerIds = opts?.preloadedViewerServerIds ? [...new Set(opts.preloadedViewerServerIds)] : undefined;
  const canSingleBatch = !opts?.alwaysHideNonFriends && Boolean(preloadedServerIds && preloadedServerIds.length > 0);
  let viewerServerIds = preloadedServerIds;
  let lookupUserIds = canSingleBatch ? otherBotIds : [];

  const viewerBotUser = alias(user, "hmb_viewer_bot_user");
  const viewerOwnerUser = alias(user, "hmb_viewer_owner_user");
  const viewerOwnerMember = alias(communityServerMember, "hmb_viewer_owner_member");
  let reqRows: Array<{ peerId: string }> = [];
  let addrRows: Array<{ peerId: string }> = [];
  let sharedRows: Array<{ userId: string; ownerUserId: string | null }> = [];
  let nonFriendBotIds: string[] = [];

  for (let pass = 0; pass < 2; pass += 1) {
    const sharedQuery = viewerServerIds && viewerServerIds.length > 0 && lookupUserIds.length > 0
      ? db
          .select({
            userId: communityServerMember.userId,
            ownerUserId: viewerBotUser.ownerUserId,
          })
          .from(communityServerMember)
          .innerJoin(viewerBotUser, eq(viewerBotUser.id, communityServerMember.userId))
          .innerJoin(
            viewerOwnerUser,
            and(
              eq(viewerOwnerUser.id, viewerBotUser.ownerUserId),
              isNull(viewerOwnerUser.deletedAt),
            ),
          )
          .innerJoin(
            viewerOwnerMember,
            and(
              eq(viewerOwnerMember.serverId, communityServerMember.serverId),
              eq(viewerOwnerMember.userId, viewerBotUser.ownerUserId),
            ),
          )
          .where(and(
            inArray(communityServerMember.serverId, jsonTextSet(db, viewerServerIds)),
            inArray(communityServerMember.userId, jsonTextSet(db, lookupUserIds)),
            eq(communityServerMember.hideMyBots, false),
          ))
      : null;
    if (pass === 0) {
      if (sharedQuery) {
        [reqRows, addrRows, sharedRows] = await runBatch(db, [reqQuery, addrQuery, sharedQuery]);
      } else {
        [reqRows, addrRows] = await runBatch(db, [reqQuery, addrQuery]);
      }
      const friendIds = new Set([...reqRows, ...addrRows].map((r) => r.peerId));
      nonFriendBotIds = otherBotIds.filter((id) => !friendIds.has(id));
      if (nonFriendBotIds.length === 0) return hidden;
      if (opts?.alwaysHideNonFriends) {
        for (const id of nonFriendBotIds) hidden.add(id);
        return hidden;
      }
      if (sharedQuery) break;
      viewerServerIds = preloadedServerIds
        ?? (
          await db
            .select({ serverId: communityServerMember.serverId })
            .from(communityServerMember)
            .where(eq(communityServerMember.userId, viewerId))
        ).map((r) => r.serverId);
      if (viewerServerIds.length === 0) {
        for (const id of nonFriendBotIds) hidden.add(id);
        return hidden;
      }
      lookupUserIds = nonFriendBotIds;
    } else {
      sharedRows = await sharedQuery!;
    }
  }

  const visibleBotIds = new Set(
    sharedRows
      .filter((row) => Boolean(row.ownerUserId) && row.ownerUserId !== row.userId)
      .map((row) => row.userId),
  );
  for (const id of nonFriendBotIds) {
    if (!visibleBotIds.has(id)) hidden.add(id);
  }
  return hidden;
}

/**
 * Single-RTT resolution of `(botId, channelId)` pairs whose wake `TYPING_START`
 * must NOT be broadcast to `channelRoom`:
 * - Key absent: visible channel -> broadcast `TYPING_START` to `channelRoom`.
 * - Key present with `ownerUserId: string`: hidden from `channelRoom`, but
 *   `ownerUserId` has verified read access to `channelId` -> unicast ONLY to `ownerUserId`.
 * - Key present with `null`: hidden and fully suppressed (0 recipients; e.g.
 *   unattended private channel where owner lacks access, `perm_none` override,
 *   Group DM without owner, or missing/unknown channel).
 *
 * Visibility rules:
 * - Server channels (`serverId IS NOT NULL`) where owner is absent or `bot.hide_my_bots !== 0`.
 * - Group DMs / Group DM side-threads (`serverId IS NULL` and anchor `type = 'group_dm'`)
 *   that include any peer who is neither the bot's owner nor an accepted friend of the bot.
 * - 1:1 DMs and work threads are never suppressed.
 */
export async function resolveHiddenBotChannelKeys(
  db: Database,
  pairs: readonly { botId: string; channelId: string }[],
): Promise<Map<string, string | null>> {
  const hiddenTargets = new Map<string, string | null>();
  if (pairs.length === 0) return hiddenTargets;

  const uniqueChannelIds = [...new Set(pairs.map((p) => p.channelId))];
  const uniqueBotIds = [...new Set(pairs.map((p) => p.botId))];
  const anchorChannel = aliasedTable(communityChannel, "wake_anchor_channel");
  const anchorCategory = alias(communityCategory, "wake_anchor_category");
  const botMember = alias(communityServerMember, "wake_bot_member");
  const botUser = alias(user, "wake_bot_user");
  const ownerUser = alias(user, "wake_owner_user");
  const ownerMember = alias(communityServerMember, "wake_owner_member");
  const ownerAccess = alias(communityChannelMember, "wake_owner_access");
  const ownerPermNone = alias(communityChannelMember, "wake_owner_perm_none");

  const joined = await db
    .select({
      channelId: communityChannel.id,
      serverId: communityChannel.serverId,
      type: communityChannel.type,
      parentChannelId: communityChannel.parentChannelId,
      anchorType: sql<string | null>`${anchorChannel.type}`.as("wake_anchor_type"),
      anchorCreatorId: sql<string | null>`${anchorChannel.creatorId}`.as("wake_anchor_creator_id"),
      anchorPrivate: anchorCategory.private,
      botId: botMember.userId,
      isBot: botUser.isBot,
      ownerUserId: botUser.ownerUserId,
      ownerRecordId: sql<string | null>`${ownerUser.id}`.as("wake_owner_record_id"),
      ownerDeletedAt: sql<string | null>`${ownerUser.deletedAt}`.as("wake_owner_deleted_at"),
      ownerMemberUserId: sql<string | null>`${ownerMember.userId}`.as("wake_owner_member_user_id"),
      ownerRole: ownerMember.role,
      ownerHideMyBots: botMember.hideMyBots,
      botAccessMode: botMember.botAccessMode,
      ownerAccessUserId: sql<string | null>`${ownerAccess.userId}`.as("wake_owner_access_user_id"),
      ownerPermNoneUserId: sql<string | null>`${ownerPermNone.userId}`.as("wake_owner_perm_none_user_id"),
    })
    .from(communityChannel)
    .leftJoin(
      anchorChannel,
      eq(anchorChannel.id, sql`coalesce(${communityChannel.parentChannelId}, ${communityChannel.id})`),
    )
    .leftJoin(anchorCategory, eq(anchorCategory.id, anchorChannel.categoryId))
    .leftJoin(
      botMember,
      and(
        eq(botMember.serverId, communityChannel.serverId),
        inArray(botMember.userId, jsonTextSet(db, uniqueBotIds)),
      ),
    )
    .leftJoin(botUser, eq(botUser.id, botMember.userId))
    .leftJoin(ownerUser, eq(ownerUser.id, botUser.ownerUserId))
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityChannel.serverId),
        eq(ownerMember.userId, botUser.ownerUserId),
      ),
    )
    .leftJoin(
      ownerAccess,
      and(
        eq(ownerAccess.channelId, anchorChannel.id),
        eq(ownerAccess.userId, botUser.ownerUserId),
        eq(ownerAccess.relation, "access"),
      ),
    )
    .leftJoin(
      ownerPermNone,
      and(
        eq(ownerPermNone.channelId, anchorChannel.id),
        eq(ownerPermNone.userId, botUser.ownerUserId),
        eq(ownerPermNone.relation, "perm_none"),
      ),
    )
    .where(inArray(communityChannel.id, jsonTextSet(db, uniqueChannelIds)));

  const channelMeta = new Map<
    string,
    { serverId: string | null; type: string; parentChannelId: string | null; anchorType: string | null }
  >();
  const visibleServerPairs = new Set<string>();
  const hiddenServerOwnerTargets = new Map<string, string>();
  for (const row of joined) {
    if (!channelMeta.has(row.channelId)) {
      channelMeta.set(row.channelId, {
        serverId: row.serverId,
        type: row.type,
        parentChannelId: row.parentChannelId,
        anchorType: row.anchorType,
      });
    }
    if (!row.serverId || !row.botId || row.isBot !== true) continue;
    if (normalizeAccessMode(row.botAccessMode) === "read_only") continue;
    const key = `${row.botId}\u0000${row.channelId}`;
    const hasActiveOwnerMember =
      Boolean(row.ownerUserId)
      && row.ownerUserId !== row.botId
      && row.ownerRecordId === row.ownerUserId
      && row.ownerDeletedAt == null
      && row.ownerMemberUserId != null;
    if (row.ownerHideMyBots === false && hasActiveOwnerMember) {
      visibleServerPairs.add(key);
      continue;
    }
    if (hasActiveOwnerMember) {
      const passesPrivacy =
        !row.anchorPrivate || row.anchorCreatorId === row.ownerUserId || row.ownerAccessUserId != null;
      const passesPermission =
        row.ownerRole === "owner" || row.ownerRole === "admin" || row.ownerPermNoneUserId == null;
      if (passesPrivacy && passesPermission) {
        hiddenServerOwnerTargets.set(key, row.ownerUserId!);
      }
    }
  }

  const groupDmPairs: Array<{ botId: string; channelId: string; anchorId: string }> = [];
  for (const pair of pairs) {
    const key = `${pair.botId}\u0000${pair.channelId}`;
    const meta = channelMeta.get(pair.channelId);
    if (!meta) {
      hiddenTargets.set(key, null);
      continue;
    }
    if (meta.serverId) {
      if (!visibleServerPairs.has(key)) {
        hiddenTargets.set(key, hiddenServerOwnerTargets.get(key) ?? null);
      }
    } else if (meta.type === "group_dm") {
      groupDmPairs.push({ botId: pair.botId, channelId: pair.channelId, anchorId: pair.channelId });
    } else if (meta.type === "thread") {
      if (!meta.parentChannelId) {
        hiddenTargets.set(key, null);
      } else if (!meta.anchorType || meta.anchorType === "group_dm") {
        groupDmPairs.push({ botId: pair.botId, channelId: pair.channelId, anchorId: meta.parentChannelId });
      }
    }
  }

  if (groupDmPairs.length > 0) {
    const gdmAnchorIds = [...new Set(groupDmPairs.map((p) => p.anchorId))];
    const gdmBotIds = [...new Set(groupDmPairs.map((p) => p.botId))];
    const gdmOwnerUser = alias(user, "wake_gdm_owner_user");
    const [gdmMembers, botUsers, fwdFriends, revFriends] = await runBatch(db, [
      db
        .select({ channelId: communityChannelMember.channelId, userId: communityChannelMember.userId })
        .from(communityChannelMember)
        .where(and(inArray(communityChannelMember.channelId, jsonTextSet(db, gdmAnchorIds)), eq(communityChannelMember.relation, "access"))),
      db
        .select({
          id: user.id,
          isBot: user.isBot,
          ownerUserId: user.ownerUserId,
          ownerRecordId: sql<string | null>`${gdmOwnerUser.id}`.as("owner_record_id"),
          ownerDeletedAt: sql<string | null>`${gdmOwnerUser.deletedAt}`.as("owner_deleted_at"),
        })
        .from(user)
        .leftJoin(gdmOwnerUser, eq(gdmOwnerUser.id, user.ownerUserId))
        .where(inArray(user.id, jsonTextSet(db, gdmBotIds))),
      db
        .select({ botId: communityFriendship.requesterId, peerId: communityFriendship.addresseeId })
        .from(communityFriendship)
        .where(and(inArray(communityFriendship.requesterId, jsonTextSet(db, gdmBotIds)), eq(communityFriendship.status, "accepted"))),
      db
        .select({ botId: communityFriendship.addresseeId, peerId: communityFriendship.requesterId })
        .from(communityFriendship)
        .where(and(inArray(communityFriendship.addresseeId, jsonTextSet(db, gdmBotIds)), eq(communityFriendship.status, "accepted"))),
    ]);
    const botInfoById = new Map(botUsers.map((r) => [r.id, r]));
    const friendsByBot = new Map<string, Set<string>>();
    for (const row of [...fwdFriends, ...revFriends]) {
      let set = friendsByBot.get(row.botId);
      if (!set) { set = new Set(); friendsByBot.set(row.botId, set); }
      set.add(row.peerId);
    }
    const membersByAnchor = new Map<string, Set<string>>();
    for (const row of gdmMembers) {
      let set = membersByAnchor.get(row.channelId);
      if (!set) { set = new Set(); membersByAnchor.set(row.channelId, set); }
      set.add(row.userId);
    }
    for (const pair of groupDmPairs) {
      const botInfo = botInfoById.get(pair.botId);
      const ownerId = botInfo?.ownerUserId ?? null;
      const friends = friendsByBot.get(pair.botId);
      const members = membersByAnchor.get(pair.anchorId);
      let hasNonFriend = false;
      if (members) {
        for (const uid of members) {
          if (uid !== pair.botId && uid !== ownerId && !friends?.has(uid)) {
            hasNonFriend = true;
            break;
          }
        }
      }
      if (hasNonFriend) {
        const canUnicastOwner =
          botInfo?.isBot === true
          && ownerId != null
          && ownerId !== pair.botId
          && botInfo.ownerRecordId === ownerId
          && botInfo.ownerDeletedAt == null
          && Boolean(members?.has(ownerId));
        hiddenTargets.set(`${pair.botId}\u0000${pair.channelId}`, canUnicastOwner ? ownerId : null);
      }
    }
  }

  return hiddenTargets;
}

export type PublicProfileIdentity =
  | { kind: "human" }
  | {
      kind: "bot";
      runtime: string | null;
      ownerProfile: { id: string; handle: string };
      ownedByViewer: boolean;
    };

export type PublicProfileForViewer = {
  id: string;
  name: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
  aboutMe: string;
  bannerColor: string | null;
  statusEmoji: string | null;
  statusText: string | null;
  identity: PublicProfileIdentity;
};

function buildPublicProfileForViewerQuery(
  db: Database,
  targetUserId: string,
) {
  const target = alias(user, "profile_target");
  const owner = alias(user, "profile_owner");
  return db
    .select({
      id: target.id,
      name: target.name,
      discriminator: target.discriminator,
      image: target.image,
      avatarVersion: target.avatarVersion,
      isBot: target.isBot,
      aboutMe: communityUserProfile.aboutMe,
      bannerColor: communityUserProfile.bannerColor,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
      runtime: communityBotBinding.runtime,
      ownerId: sql<string | null>`${owner.id}`.as("owner_id"),
      ownerName: sql<string | null>`${owner.name}`.as("owner_name"),
      ownerDiscriminator: sql<string | null>`${owner.discriminator}`.as("owner_discriminator"),
    })
    .from(target)
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, target.id))
    .leftJoin(communityBotBinding, eq(communityBotBinding.userId, target.id))
    .leftJoin(owner, and(eq(owner.id, target.ownerUserId), isNull(owner.deletedAt)))
    .where(
      and(
        eq(target.id, targetUserId),
        isNull(target.deletedAt),
        or(eq(target.isBot, false), isNotNull(owner.id)),
      ),
    )
    .limit(1);
}

type PublicProfileForViewerRow = Awaited<ReturnType<typeof buildPublicProfileForViewerQuery>>[number];

function mapPublicProfileForViewerRow(
  row: PublicProfileForViewerRow | undefined,
  viewerUserId: string,
): PublicProfileForViewer | null {
  if (!row) return null;

  const identity: PublicProfileIdentity = row.isBot
    ? {
        kind: "bot",
        runtime: row.runtime ?? null,
        ownerProfile: {
          id: row.ownerId!,
          handle: formatHandle(row.ownerName!, row.ownerDiscriminator!),
        },
        ownedByViewer: row.ownerId === viewerUserId,
      }
    : { kind: "human" };

  return {
    id: row.id,
    name: row.name,
    discriminator: row.discriminator,
    image: row.image,
    avatarVersion: row.avatarVersion,
    aboutMe: row.aboutMe ?? "",
    bannerColor: row.bannerColor ?? null,
    statusEmoji: row.statusEmoji ?? null,
    statusText: row.statusText,
    identity,
  };
}

export async function getPublicProfileForViewer(
  db: Database,
  targetUserId: string,
  viewerUserId: string,
): Promise<PublicProfileForViewer | null> {
  const [row] = await buildPublicProfileForViewerQuery(db, targetUserId);
  return mapPublicProfileForViewerRow(row, viewerUserId);
}

export async function getPublicProfileCardInputs(
  db: Database,
  targetUserId: string,
  viewerUserId: string,
): Promise<{
  profile: PublicProfileForViewer | null;
  viewerServerIds: string[];
  targetServerIds: string[];
}> {
  if (targetUserId === viewerUserId) {
    const [profileRows, viewerServerRows] = await runBatch(db, [
      buildPublicProfileForViewerQuery(db, targetUserId),
      buildListMemberServerIdsQuery(db, viewerUserId),
    ]);
    const viewerServerIds = viewerServerRows.map((r) => r.serverId);
    return {
      profile: mapPublicProfileForViewerRow(profileRows[0], viewerUserId),
      viewerServerIds,
      targetServerIds: viewerServerIds,
    };
  }
  const [profileRows, viewerServerRows, targetServerRows] = await runBatch(db, [
    buildPublicProfileForViewerQuery(db, targetUserId),
    buildListMemberServerIdsQuery(db, viewerUserId),
    buildListMemberServerIdsQuery(db, targetUserId),
  ]);
  return {
    profile: mapPublicProfileForViewerRow(profileRows[0], viewerUserId),
    viewerServerIds: viewerServerRows.map((r) => r.serverId),
    targetServerIds: targetServerRows.map((r) => r.serverId),
  };
}

export async function getProfilesByUserIds(db: Database, userIds: string[]) {
  return queryInChunks(userIds, D1_MAX_IN_PARAMS, (ids) =>
    db.select().from(communityUserProfile).where(inArray(communityUserProfile.userId, ids)),
  );
}

export function buildGetProfileQuery(db: Database, userId: string) {
  return db
    .select()
    .from(communityUserProfile)
    .where(eq(communityUserProfile.userId, userId))
    .limit(1);
}

export async function getProfile(db: Database, userId: string) {
  const [row] = await buildGetProfileQuery(db, userId);
  return row ?? null;
}

export async function getNotifyBotMemoryUpdates(
  db: Database,
  userId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ notifyBotMemoryUpdates: communityUserProfile.notifyBotMemoryUpdates })
    .from(communityUserProfile)
    .where(eq(communityUserProfile.userId, userId))
    .limit(1);
  return row?.notifyBotMemoryUpdates !== 0;
}

export async function setNotifyBotMemoryUpdates(
  db: Database,
  userId: string,
  notifyBotMemoryUpdates: boolean,
): Promise<{ notifyBotMemoryUpdates: boolean }> {
  const [row] = await db
    .insert(communityUserProfile)
    .values({
      userId,
      notifyBotMemoryUpdates: notifyBotMemoryUpdates ? 1 : 0,
    })
    .onConflictDoUpdate({
      target: communityUserProfile.userId,
      set: {
        notifyBotMemoryUpdates: sql`excluded.notify_bot_memory_updates`,
      },
    })
    .returning({ notifyBotMemoryUpdates: communityUserProfile.notifyBotMemoryUpdates });
  return { notifyBotMemoryUpdates: row?.notifyBotMemoryUpdates !== 0 };
}

export async function updateProfile(
  db: Database,
  userId: string,
  data: {
    aboutMe?: string;
    bannerColor?: string | null;
    statusEmoji?: string | null;
    statusText?: string | null;
  },
) {
  const [row] = await db
    .insert(communityUserProfile)
    .values({
      userId,
      aboutMe: data.aboutMe ?? "",
      bannerColor: data.bannerColor ?? null,
      statusEmoji: data.statusEmoji ?? null,
      statusText: data.statusText === undefined ? "" : data.statusText,
    })
    .onConflictDoUpdate({
      target: communityUserProfile.userId,
      set: {
        ...(data.aboutMe !== undefined ? { aboutMe: data.aboutMe } : {}),
        ...(data.bannerColor !== undefined ? { bannerColor: data.bannerColor } : {}),
        ...(data.statusEmoji !== undefined ? { statusEmoji: data.statusEmoji } : {}),
        ...(data.statusText !== undefined ? { statusText: data.statusText } : {}),
      },
    })
    .returning();
  return row!;
}

export async function updateBotProfileAboutMe(db: Database, botId: string, aboutMe: string) {
  const [row] = await db
    .insert(communityUserProfile)
    .values({ userId: botId, aboutMe, bannerColor: null, statusEmoji: null, statusText: "" })
    .onConflictDoUpdate({ target: communityUserProfile.userId, set: { aboutMe } })
    .returning();
  return row!;
}

export type JoinedResourceProfileRow = {
  id: string;
  name: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
  isBot: boolean;
  ownerUserId: string | null;
  aboutMe: string | null;
  bannerColor: string | null;
  statusEmoji: string | null;
  statusText: string | null;
  ownerHideMyBots?: boolean | null;
};

export const JOINED_PROFILE_EXTRA_COLUMNS = {
  isBot: user.isBot,
  aboutMe: communityUserProfile.aboutMe,
  bannerColor: communityUserProfile.bannerColor,
  statusEmoji: communityUserProfile.statusEmoji,
  statusText: communityUserProfile.statusText,
} as const;

export const RESOURCE_PROFILE_COLUMNS = {
  id: user.id,
  name: user.name,
  discriminator: user.discriminator,
  image: user.image,
  avatarVersion: user.avatarVersion,
  ownerUserId: user.ownerUserId,
  ...JOINED_PROFILE_EXTRA_COLUMNS,
} as const;

export function buildResourceProfilesQuery(
  db: Database,
  uniqueIds: readonly string[],
  serverId?: string | null,
) {
  if (serverId) {
    const serverVis = createServerBotVisibilityJoinPlan("res_profile", {
      botUser: user,
      serverId,
    });
    return serverVis
      .apply(
        db
          .select({ ...RESOURCE_PROFILE_COLUMNS, ownerHideMyBots: serverVis.ownerHideMyBots })
          .from(user)
          .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id)),
      )
      .where(inArray(user.id, jsonTextSet(db, uniqueIds)));
  }
  return db
    .select(RESOURCE_PROFILE_COLUMNS)
    .from(user)
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .where(inArray(user.id, jsonTextSet(db, uniqueIds)));
}

export function hiddenBotIdsFromServerProfileRows(rows: readonly JoinedResourceProfileRow[]): Set<string> {
  return new Set(rows.filter((row) => isHiddenServerBotRow(row)).map((row) => row.id));
}

export function parseResourceProfileRows(
  rows: readonly JoinedResourceProfileRow[],
  hiddenBotIds: ReadonlySet<string>,
) {
  return rows.map((row) =>
    projectCommunityResourceProfile({
      id: row.id,
      name: row.name,
      discriminator: row.discriminator,
      image: row.image,
      avatarVersion: row.avatarVersion,
      isBot: row.isBot,
      revealBot: row.isBot && !hiddenBotIds.has(row.id),
      ownerUserId: row.ownerUserId,
      includeOwnerForAll: true,
      aboutMe: row.aboutMe,
      bannerColor: row.bannerColor,
      statusEmoji: row.statusEmoji,
      statusText: row.statusText,
      includeProfileFields: true,
    }),
  );
}

function serverIdForScope(scope: ActorVisibilityScope): string | null {
  return scope.kind === "server" || scope.kind === "broadcast_server" ? scope.serverId : null;
}

export async function resolveAndParseResourceProfiles(
  db: Database,
  rows: readonly JoinedResourceProfileRow[],
  scope: ActorVisibilityScope,
) {
  if (rows.length === 0) return [];
  let hiddenBotIds: Set<string>;
  if (scope.kind === "server" || scope.kind === "broadcast_server") {
    hiddenBotIds = hiddenBotIdsFromServerProfileRows(rows);
    if (scope.kind === "server" && scope.revealToOwner && scope.viewerId) {
      for (const row of rows) {
        if (row.id === scope.viewerId || row.ownerUserId === scope.viewerId) {
          hiddenBotIds.delete(row.id);
        }
      }
    }
  } else {
    hiddenBotIds = rows.some((r) => r.isBot)
      ? await resolveHiddenBotIds(db, scope, rows)
      : new Set<string>();
  }
  return parseResourceProfileRows(rows, hiddenBotIds);
}

export async function getResourceProfiles(
  db: Database,
  userIds: readonly string[],
  scope: ActorVisibilityScope,
) {
  const uniqueIds = [...new Set(userIds)];
  if (uniqueIds.length === 0) return [];
  const rows = await buildResourceProfilesQuery(db, uniqueIds, serverIdForScope(scope));
  return resolveAndParseResourceProfiles(db, rows, scope);
}
