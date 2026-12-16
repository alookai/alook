import { projectCommunityResourceProfile } from "../../../community/resources";
import { isHiddenServerBotRow } from "../../../community/status-presets";
import { D1_MAX_IN_PARAMS, queryInChunks } from "../chunk";
import { jsonTextSet } from "../json-set";
import { runBatch } from "../../batch";
import { sql, and, inArray, eq, isNotNull, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { communityBotBinding } from "../../community-machine-schema";
import {
  communityChannel,
  communityChannelMember,
  communityFriendship,
  communityServerMember,
  communityUserProfile,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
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

export type ResourceProfileMask = {
  viewerId: string;
  serverId?: string | null;
  alwaysHideNonFriends?: boolean;
};

/**
 * Uniform per-server bot masking: inside `serverId`, a bot is hidden for
 * EVERYONE (non-friends, friends, admins, owner) unless its owner is a member
 * of `serverId` with `hide_my_bots = 0`.
 */
export async function resolveHiddenBotIdsInServer(
  db: Database,
  serverId: string,
  candidates: readonly BotMaskCandidate[],
): Promise<Set<string>> {
  const hidden = new Set<string>();
  const bots = new Map<string, string | null>();
  for (const c of candidates) {
    if (c.isBot === true) bots.set(c.id, c.ownerUserId ?? null);
  }
  if (bots.size === 0) return hidden;

  const ownerIds = [...new Set([...bots.values()].filter((id): id is string => Boolean(id)))];
  const ownerRows = ownerIds.length > 0
    ? await db
        .select({ userId: communityServerMember.userId, hideMyBots: communityServerMember.hideMyBots })
        .from(communityServerMember)
        .where(and(eq(communityServerMember.serverId, serverId), inArray(communityServerMember.userId, jsonTextSet(db, ownerIds))))
    : [];
  const visibleOwnerIds = new Set(ownerRows.filter((r) => !r.hideMyBots).map((r) => r.userId));
  for (const [botId, ownerUserId] of bots) {
    if (!ownerUserId || !visibleOwnerIds.has(ownerUserId)) hidden.add(botId);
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
  const [reqRows, addrRows] = await runBatch(db, [
    db
      .select({ peerId: communityFriendship.addresseeId })
      .from(communityFriendship)
      .where(and(eq(communityFriendship.requesterId, viewerId), eq(communityFriendship.status, "accepted"), inArray(communityFriendship.addresseeId, jsonTextSet(db, otherBotIds)))),
    db
      .select({ peerId: communityFriendship.requesterId })
      .from(communityFriendship)
      .where(and(eq(communityFriendship.addresseeId, viewerId), eq(communityFriendship.status, "accepted"), inArray(communityFriendship.requesterId, jsonTextSet(db, otherBotIds)))),
  ]);
  const friendIds = new Set([...reqRows, ...addrRows].map((r) => r.peerId));
  const nonFriendBots = [...otherBots.values()].filter((b) => !friendIds.has(b.id));
  if (nonFriendBots.length === 0) return hidden;

  if (opts?.alwaysHideNonFriends) {
    for (const bot of nonFriendBots) hidden.add(bot.id);
    return hidden;
  }

  const viewerServerIds = opts?.preloadedViewerServerIds
    ? [...opts.preloadedViewerServerIds]
    : (
        await db
          .select({ serverId: communityServerMember.serverId })
          .from(communityServerMember)
          .where(eq(communityServerMember.userId, viewerId))
      ).map((r) => r.serverId);
  if (viewerServerIds.length === 0) {
    for (const bot of nonFriendBots) hidden.add(bot.id);
    return hidden;
  }

  const ownerIds = [...new Set(nonFriendBots.map((b) => b.ownerUserId).filter((id): id is string => Boolean(id)))];
  const lookupUserIds = [...new Set([...nonFriendBots.map((b) => b.id), ...ownerIds])];
  const sharedRows = await db
    .select({
      serverId: communityServerMember.serverId,
      userId: communityServerMember.userId,
      hideMyBots: communityServerMember.hideMyBots,
    })
    .from(communityServerMember)
    .where(
      and(
        inArray(communityServerMember.serverId, jsonTextSet(db, viewerServerIds)),
        inArray(communityServerMember.userId, jsonTextSet(db, lookupUserIds)),
      ),
    );

  const botServers = new Map<string, Set<string>>();
  const visibleOwnerServers = new Map<string, Set<string>>();
  const nonFriendBotIdSet = new Set(nonFriendBots.map((b) => b.id));
  for (const row of sharedRows) {
    if (nonFriendBotIdSet.has(row.userId)) {
      let s = botServers.get(row.userId);
      if (!s) { s = new Set(); botServers.set(row.userId, s); }
      s.add(row.serverId);
    }
    if (!row.hideMyBots) {
      let s = visibleOwnerServers.get(row.userId);
      if (!s) { s = new Set(); visibleOwnerServers.set(row.userId, s); }
      s.add(row.serverId);
    }
  }

  for (const bot of nonFriendBots) {
    const bServers = botServers.get(bot.id);
    const oVisible = bot.ownerUserId ? visibleOwnerServers.get(bot.ownerUserId) : undefined;
    const visible = Boolean(bServers && oVisible && [...bServers].some((sid) => oVisible.has(sid)));
    if (!visible) hidden.add(bot.id);
  }
  return hidden;
}

export async function resolveHiddenBotIdsByUserIds(
  db: Database,
  viewerId: string,
  userIds: readonly string[],
  opts?: BotMaskOptions,
): Promise<Set<string>> {
  const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return new Set();
  const rows = (
    await db
      .select({ id: user.id, isBot: user.isBot, ownerUserId: user.ownerUserId })
      .from(user)
      .where(inArray(user.id, jsonTextSet(db, uniqueIds)))
  ).filter((row) => row.isBot === true);
  if (rows.length === 0) return new Set();
  return resolveHiddenBotIdsForViewer(db, viewerId, rows, opts);
}

export async function isBotHiddenForViewer(
  db: Database,
  viewerId: string,
  botId: string,
  opts?: BotMaskOptions,
): Promise<boolean> {
  if (!botId) return false;
  return (await resolveHiddenBotIdsByUserIds(db, viewerId, [botId], opts)).has(botId);
}

/**
 * Single-RTT resolution of `(botId, channelId)` pairs whose wake `TYPING_START`
 * must be suppressed:
 * - Server channels (`serverId IS NOT NULL`) where `owner.hide_my_bots !== 0`.
 * - Group DMs / Group DM side-threads (`serverId IS NULL` and `type IN ('group_dm', 'thread')`)
 *   that include any peer who is neither the bot's owner nor an accepted friend of the bot.
 * - 1:1 DMs and work threads are never suppressed.
 */
export async function resolveHiddenBotChannelKeys(
  db: Database,
  pairs: readonly { botId: string; channelId: string }[],
): Promise<Set<string>> {
  const hiddenKeys = new Set<string>();
  if (pairs.length === 0) return hiddenKeys;

  const uniqueChannelIds = [...new Set(pairs.map((p) => p.channelId))];
  const uniqueBotIds = [...new Set(pairs.map((p) => p.botId))];
  const botMember = alias(communityServerMember, "wake_bot_member");
  const ownerMember = alias(communityServerMember, "wake_owner_member");

  const joined = await db
    .select({
      channelId: communityChannel.id,
      serverId: communityChannel.serverId,
      type: communityChannel.type,
      parentChannelId: communityChannel.parentChannelId,
      botId: botMember.userId,
      isBot: user.isBot,
      ownerHideMyBots: ownerMember.hideMyBots,
    })
    .from(communityChannel)
    .leftJoin(
      botMember,
      and(
        eq(botMember.serverId, communityChannel.serverId),
        inArray(botMember.userId, jsonTextSet(db, uniqueBotIds)),
      ),
    )
    .leftJoin(user, eq(user.id, botMember.userId))
    .leftJoin(
      ownerMember,
      and(
        eq(ownerMember.serverId, communityChannel.serverId),
        eq(ownerMember.userId, user.ownerUserId),
      ),
    )
    .where(inArray(communityChannel.id, jsonTextSet(db, uniqueChannelIds)));

  const channelMeta = new Map<string, { serverId: string | null; type: string; parentChannelId: string | null }>();
  const visibleServerPairs = new Set<string>();
  for (const row of joined) {
    if (!channelMeta.has(row.channelId)) {
      channelMeta.set(row.channelId, {
        serverId: row.serverId,
        type: row.type,
        parentChannelId: row.parentChannelId,
      });
    }
    if (row.serverId && row.botId && row.isBot === true && row.ownerHideMyBots === false) {
      visibleServerPairs.add(`${row.botId}\u0000${row.channelId}`);
    }
  }

  const groupDmPairs: Array<{ botId: string; channelId: string; anchorId: string }> = [];
  for (const pair of pairs) {
    const meta = channelMeta.get(pair.channelId);
    if (!meta) continue;
    if (meta.serverId) {
      if (!visibleServerPairs.has(`${pair.botId}\u0000${pair.channelId}`)) {
        hiddenKeys.add(`${pair.botId}\u0000${pair.channelId}`);
      }
    } else if (meta.type === "group_dm" || meta.type === "thread") {
      const anchorId = meta.type === "thread" ? meta.parentChannelId : pair.channelId;
      if (anchorId) groupDmPairs.push({ botId: pair.botId, channelId: pair.channelId, anchorId });
    }
  }

  if (groupDmPairs.length > 0) {
    const gdmAnchorIds = [...new Set(groupDmPairs.map((p) => p.anchorId))];
    const gdmBotIds = [...new Set(groupDmPairs.map((p) => p.botId))];
    const [gdmMembers, botUsers, fwdFriends, revFriends] = await runBatch(db, [
      db
        .select({ channelId: communityChannelMember.channelId, userId: communityChannelMember.userId })
        .from(communityChannelMember)
        .where(and(inArray(communityChannelMember.channelId, jsonTextSet(db, gdmAnchorIds)), eq(communityChannelMember.relation, "access"))),
      db
        .select({ id: user.id, ownerUserId: user.ownerUserId })
        .from(user)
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
    const ownerByBot = new Map(botUsers.map((r) => [r.id, r.ownerUserId]));
    const friendsByBot = new Map<string, Set<string>>();
    for (const row of [...fwdFriends, ...revFriends]) {
      let set = friendsByBot.get(row.botId);
      if (!set) { set = new Set(); friendsByBot.set(row.botId, set); }
      set.add(row.peerId);
    }
    const membersByAnchor = new Map<string, string[]>();
    for (const row of gdmMembers) {
      let list = membersByAnchor.get(row.channelId);
      if (!list) { list = []; membersByAnchor.set(row.channelId, list); }
      list.push(row.userId);
    }
    for (const pair of groupDmPairs) {
      const ownerId = ownerByBot.get(pair.botId);
      const friends = friendsByBot.get(pair.botId);
      const members = membersByAnchor.get(pair.anchorId) ?? [];
      const hasNonFriend = members.some((uid) => uid !== pair.botId && uid !== ownerId && !friends?.has(uid));
      if (hasNonFriend) hiddenKeys.add(`${pair.botId}\u0000${pair.channelId}`);
    }
  }

  return hiddenKeys;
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

export async function getPublicProfileForViewer(
  db: Database,
  targetUserId: string,
  viewerUserId: string,
): Promise<PublicProfileForViewer | null> {
  const target = alias(user, "profile_target");
  const owner = alias(user, "profile_owner");
  const [row] = await db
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
      ownerId: owner.id,
      ownerName: owner.name,
      ownerDiscriminator: owner.discriminator,
      ownedByViewer: eq(owner.id, viewerUserId).mapWith(Boolean),
    })
    .from(target)
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, target.id))
    .leftJoin(communityBotBinding, eq(communityBotBinding.userId, target.id))
    .leftJoin(owner, and(eq(owner.id, target.ownerUserId), isNull(owner.deletedAt)))
    .where(and(eq(target.id, targetUserId), isNull(target.deletedAt), or(eq(target.isBot, false), isNotNull(owner.id))))
    .limit(1);
  if (!row) return null;

  const identity: PublicProfileIdentity = row.isBot
    ? {
        kind: "bot",
        runtime: row.runtime ?? null,
        ownerProfile: { id: row.ownerId!, handle: formatHandle(row.ownerName!, row.ownerDiscriminator!) },
        ownedByViewer: row.ownedByViewer,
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

export async function getProfilesByUserIds(db: Database, userIds: string[]) {
  return queryInChunks(userIds, D1_MAX_IN_PARAMS, (ids) =>
    db.select().from(communityUserProfile).where(inArray(communityUserProfile.userId, ids)),
  );
}

export async function getProfile(db: Database, userId: string) {
  const [row] = await db
    .select()
    .from(communityUserProfile)
    .where(eq(communityUserProfile.userId, userId));
  return row ?? null;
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
  profileUserId: string | null;
  aboutMe: string | null;
  bannerColor: string | null;
  statusEmoji: string | null;
  statusText: string | null;
  ownerHideMyBots?: boolean | null;
};

export const RESOURCE_PROFILE_COLUMNS = {
  id: user.id,
  name: user.name,
  discriminator: user.discriminator,
  image: user.image,
  avatarVersion: user.avatarVersion,
  isBot: user.isBot,
  ownerUserId: user.ownerUserId,
  profileUserId: sql<string | null>`${communityUserProfile.userId}`.as("profile_user_id"),
  aboutMe: communityUserProfile.aboutMe,
  bannerColor: communityUserProfile.bannerColor,
  statusEmoji: communityUserProfile.statusEmoji,
  statusText: communityUserProfile.statusText,
} as const;

export function buildResourceProfilesQuery(
  db: Database,
  uniqueIds: readonly string[],
  serverId?: string | null,
) {
  if (serverId) {
    const ownerMember = alias(communityServerMember, "res_profile_bot_owner");
    return db
      .select({ ...RESOURCE_PROFILE_COLUMNS, ownerHideMyBots: ownerMember.hideMyBots })
      .from(user)
      .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
      .leftJoin(ownerMember, and(eq(ownerMember.serverId, serverId), eq(ownerMember.userId, user.ownerUserId)))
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
  hiddenBotIds?: ReadonlySet<string>,
) {
  return rows.map((row) =>
    projectCommunityResourceProfile({
      id: row.id,
      name: row.name,
      discriminator: row.discriminator,
      image: row.image,
      avatarVersion: row.avatarVersion,
      isBot: row.isBot,
      revealBot: row.isBot && !hiddenBotIds?.has(row.id),
      ownerUserId: row.ownerUserId,
      includeOwnerForAll: true,
      aboutMe: row.aboutMe,
      bannerColor: row.bannerColor,
      statusEmoji: row.statusEmoji,
      statusText: row.statusText,
      includeProfileFields: row.profileUserId != null,
    }),
  );
}

export async function resolveAndParseResourceProfiles(
  db: Database,
  rows: readonly JoinedResourceProfileRow[],
  mask?: ResourceProfileMask,
) {
  if (rows.length === 0) return [];
  const hiddenBotIds = !mask
    ? undefined
    : mask.serverId
      ? hiddenBotIdsFromServerProfileRows(rows)
      : rows.some((r) => r.isBot)
        ? await resolveHiddenBotIdsForViewer(db, mask.viewerId, rows, {
            alwaysHideNonFriends: mask.alwaysHideNonFriends,
          })
        : undefined;
  return parseResourceProfileRows(rows, hiddenBotIds);
}

export async function getResourceProfiles(
  db: Database,
  userIds: readonly string[],
  mask?: ResourceProfileMask,
) {
  const uniqueIds = [...new Set(userIds)];
  if (uniqueIds.length === 0) return [];
  const rows = await buildResourceProfilesQuery(db, uniqueIds, mask?.serverId);
  return resolveAndParseResourceProfiles(db, rows, mask);
}
