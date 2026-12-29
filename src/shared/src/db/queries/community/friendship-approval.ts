import { and, eq, inArray } from "drizzle-orm";
import {
  communityChannelMember,
  communityFriendship,
  communityMessage,
} from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { canonicalCommunityUserImage } from "../../../community/actor-egress";
import { communityMessageProfileIds } from "../../../community/resources";
import { mapWithConcurrency } from "../../../lib/concurrency";
import { WS_EVENTS } from "../../../community/ws-events";
import type {
  CommunityWsEvent,
  FriendApprovalPayload,
  FriendApprovalProfile,
} from "../../../community/ws-events";
import { jsonTextSet } from "../json-set";
import { createOrGetDM } from "./dm";
import { createMessage, listMessagesReferencingFriendship } from "./message";
import { getResourceProfiles, resolveHiddenBotIdsForViewer } from "./user-profile";

export type FriendshipBroadcast = { userId: string; event: CommunityWsEvent };

type CommunityFriendshipRow = typeof communityFriendship.$inferSelect;

export type ProfileWithFlags = FriendApprovalProfile & {
  isBot: boolean;
  ownerUserId: string | null;
  deletedAt: string | null;
};

export type ApprovalFriendshipLike = {
  id: string;
  requesterId: string;
  addresseeId: string;
  status: string;
  needsOwnerApproval: string | null;
};

export function hasActivePair(
  profiles: Map<string, ProfileWithFlags>,
  requesterId: string,
  addresseeId: string,
): boolean {
  const req = profiles.get(requesterId);
  const addr = profiles.get(addresseeId);
  return Boolean(req && req.deletedAt === null && addr && addr.deletedAt === null);
}

export async function loadProfiles(
  db: Database,
  ids: string[],
): Promise<Map<string, ProfileWithFlags>> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return new Map();
  const profileIds = jsonTextSet(db, unique);
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
      deletedAt: user.deletedAt,
    })
    .from(user)
    .where(inArray(user.id, profileIds));
  return new Map(rows.map((r) => [r.id, { ...r, isBot: !!r.isBot }]));
}

function toCardStatus(status: string): FriendApprovalPayload["status"] {
  if (status === "accepted") return "approved";
  if (status === "denied") return "denied";
  if (status === "superseded") return "superseded";
  if (status === "cancelled") return "cancelled";
  return "pending";
}

function toProfile(p: ProfileWithFlags): FriendApprovalProfile {
  return {
    id: p.id,
    name: p.name,
    discriminator: p.discriminator,
    image: canonicalCommunityUserImage(p.id, p.image, p.avatarVersion),
    avatarVersion: p.avatarVersion,
  };
}

function botCandidatesFromProfiles(
  profiles: ReadonlyMap<string, ProfileWithFlags>,
): Array<{ id: string; isBot: true; ownerUserId: string | null }> {
  const candidates: Array<{ id: string; isBot: true; ownerUserId: string | null }> = [];
  for (const profile of profiles.values()) {
    if (profile.isBot) {
      candidates.push({
        id: profile.id,
        isBot: true,
        ownerUserId: profile.ownerUserId,
      });
    }
  }
  return candidates;
}

/**
 * Project the per-viewer `approval` payload for one friend-approval card.
 * `viewerId` is the human DM owner reading the card; `dmPeerIds` are the two
 * DM participants (owner + the owner's bot). Returns null if the friendship is
 * missing from `profiles` (defensive — should not happen for a stamped card).
 */
export function projectApproval(
  friendship: ApprovalFriendshipLike,
  viewerId: string,
  dmPeerIds: string[],
  profiles: Map<string, ProfileWithFlags>,
  hiddenBotIds: ReadonlySet<string> = new Set(),
): FriendApprovalPayload | null {
  const botPeerId = dmPeerIds.find((id) => id !== viewerId) ?? viewerId;
  const botProfile = profiles.get(botPeerId);
  const otherId =
    friendship.requesterId === botPeerId ? friendship.addresseeId : friendship.requesterId;
  const otherProfile = profiles.get(otherId);
  if (!botProfile || !otherProfile) return null;

  const status = toCardStatus(friendship.status);
  let waitingOn: FriendApprovalPayload["waitingOn"] = null;
  let waitingOnProfile: FriendApprovalProfile | null = null;

  if (friendship.status === "pending") {
    if (friendship.needsOwnerApproval === viewerId) {
      waitingOn = "you";
    } else if (otherProfile.isBot && hiddenBotIds.has(otherProfile.id)) {
      waitingOn = "addressee";
      waitingOnProfile = toProfile(otherProfile);
    } else if (friendship.needsOwnerApproval != null) {
      waitingOn = "other-owner";
      const p = profiles.get(friendship.needsOwnerApproval);
      waitingOnProfile = p ? toProfile(p) : null;
    } else {
      waitingOn = "addressee";
      const p = profiles.get(friendship.addresseeId);
      waitingOnProfile = p ? toProfile(p) : null;
    }
  }

  return {
    friendshipId: friendship.id,
    status,
    waitingOn,
    otherProfile: toProfile(otherProfile),
    botProfile: toProfile(botProfile),
    waitingOnProfile,
  };
}

async function loadApprovalMessageProfiles(
  db: Database,
  viewerId: string,
  authorId: string,
  approval: FriendApprovalPayload | undefined,
) {
  const requiredIds = communityMessageProfileIds([{ authorId, approval }]);
  const resourceProfiles = await getResourceProfiles(db, requiredIds, {
    kind: "viewer",
    viewerId,
    alwaysHideNonFriends: true,
  });
  const byId = new Map(resourceProfiles.map((profile) => [profile.id, profile]));
  const authorProfile = byId.get(authorId);
  if (!authorProfile || requiredIds.some((id) => !byId.has(id))) {
    throw new Error("Approval message profile resource missing");
  }
  return { authorProfile, profiles: resourceProfiles };
}

function cardContent(otherName: string, botName: string): string {
  return `${otherName} wants to be friends with ${botName}. Approve?`;
}

export async function createApprovalCardAndBroadcast(
  db: Database,
  friendship: CommunityFriendshipRow,
  ownerId: string,
  botId: string,
  otherId: string,
  opts: { authorKind: "human" | "bot"; skipBroadcastWhenMissingApproval?: boolean },
) {
  const dm = await createOrGetDM(db, { userId1: botId, userId2: ownerId });
  const profiles = await loadProfiles(db, [botId, otherId, ownerId, friendship.addresseeId]);
  const content = cardContent(
    profiles.get(otherId)?.name ?? "Someone",
    profiles.get(botId)?.name ?? "your bot",
  );
  const msg = await createMessage(db, {
    authorKind: opts.authorKind,
    authorId: botId,
    channelId: dm.id,
    content,
    friendshipId: friendship.id,
  });
  const hiddenBotIds = await resolveHiddenBotIdsForViewer(
    db,
    ownerId,
    botCandidatesFromProfiles(profiles),
    { alwaysHideNonFriends: true },
  );
  const approval =
    projectApproval(friendship, ownerId, [botId, ownerId], profiles, hiddenBotIds) ?? undefined;
  let broadcast: FriendshipBroadcast | undefined;
  if (approval || !opts.skipBroadcastWhenMissingApproval) {
    const { authorProfile, profiles: messageProfiles } = await loadApprovalMessageProfiles(
      db,
      ownerId,
      botId,
      approval,
    );
    broadcast = {
      userId: ownerId,
      event: {
        type: WS_EVENTS.MESSAGE_CREATE,
        channelId: dm.id,
        profiles: messageProfiles,
        message: {
          id: msg.id,
          channelId: dm.id,
          replyToId: null,
          clientNonce: null,
          attachments: [],
          seq: msg.seq,
          authorId: botId,
          authorName: authorProfile.name,
          authorAvatarVersion: authorProfile.avatarVersion,
          content: msg.content,
          type: "chat",
          createdAt: msg.createdAt,
          ...(approval ? { approval } : {}),
        },
      },
    };
  }
  return { msg, approval, broadcast };
}

export async function buildCardUpdateBroadcasts(
  db: Database,
  friendship: ApprovalFriendshipLike,
): Promise<FriendshipBroadcast[]> {
  const refs = await listMessagesReferencingFriendship(db, friendship.id);
  if (refs.length === 0) return [];
  const profiles = await loadProfiles(db, [
    ...refs.flatMap((r) => r.peerUserIds),
    friendship.requesterId,
    friendship.addresseeId,
    ...(friendship.needsOwnerApproval ? [friendship.needsOwnerApproval] : []),
  ]);
  const ownerEntries = refs
    .map((ref) => ({
      ref,
      ownerId: ref.peerUserIds.find((id) => !profiles.get(id)?.isBot),
    }))
    .filter((entry): entry is { ref: (typeof refs)[number]; ownerId: string } =>
      Boolean(entry.ownerId),
    );
  const hiddenByOwner = new Map<string, Set<string>>();
  if (friendship.status === "pending") {
    const candidateBots = botCandidatesFromProfiles(profiles);
    const uniqueOwnerIds = [...new Set(ownerEntries.map((entry) => entry.ownerId))];
    const hiddenEntries = await mapWithConcurrency(
      uniqueOwnerIds,
      4,
      async (ownerId) => [
        ownerId,
        await resolveHiddenBotIdsForViewer(db, ownerId, candidateBots, {
          alwaysHideNonFriends: true,
        }),
      ] as const,
    );
    for (const [ownerId, hiddenIds] of hiddenEntries) hiddenByOwner.set(ownerId, hiddenIds);
  }

  const broadcasts: FriendshipBroadcast[] = [];
  for (const { ref, ownerId } of ownerEntries) {
    const hiddenBotIds = hiddenByOwner.get(ownerId) ?? new Set<string>();
    const approval = projectApproval(friendship, ownerId, ref.peerUserIds, profiles, hiddenBotIds);
    if (!approval) continue;
    broadcasts.push({
      userId: ownerId,
      event: {
        type: WS_EVENTS.MESSAGE_UPDATED,
        channelId: ref.channelId,
        messageId: ref.messageId,
        approval,
      },
    });
  }
  return broadcasts;
}

export async function buildCancelledCardBroadcastsForFriendships(
  db: Database,
  friendships: readonly ApprovalFriendshipLike[],
): Promise<FriendshipBroadcast[]> {
  const pending = friendships.filter((friendship) => friendship.status === "pending");
  if (pending.length === 0) return [];
  const batches = await mapWithConcurrency(pending, 4, (friendship) =>
    buildCardUpdateBroadcasts(db, {
      ...friendship,
      status: "cancelled",
      needsOwnerApproval: null,
    }),
  );
  return batches.flat();
}

/**
 * Given DM message ids and the viewer, return the per-message `approval`
 * projection for any message stamped with a `friendshipId`. Messages without a
 * back-ref (or whose friendship was hard-deleted -> FK null) are omitted.
 */
export async function hydrateApprovalsForDmMessages(
  db: Database,
  dmMessageIds: string[],
  viewerUserId: string,
): Promise<Map<string, FriendApprovalPayload>> {
  const out = new Map<string, FriendApprovalPayload>();
  if (dmMessageIds.length === 0) return out;
  const messageIds = jsonTextSet(db, [...new Set(dmMessageIds)]);

  const rows = await db
    .select({
      messageId: communityMessage.id,
      channelId: communityMessage.channelId,
      friendshipId: communityMessage.friendshipId,
      fId: communityFriendship.id,
      requesterId: communityFriendship.requesterId,
      addresseeId: communityFriendship.addresseeId,
      status: communityFriendship.status,
      needsOwnerApproval: communityFriendship.needsOwnerApproval,
    })
    .from(communityMessage)
    .innerJoin(
      communityFriendship,
      eq(communityFriendship.id, communityMessage.friendshipId),
    )
    .where(inArray(communityMessage.id, messageIds));

  const cardChannelIds = [...new Set(rows.map((r) => r.channelId))];
  const channelIds = cardChannelIds.length ? jsonTextSet(db, cardChannelIds) : null;
  const memberRows = cardChannelIds.length
    ? await db
        .select({
          channelId: communityChannelMember.channelId,
          userId: communityChannelMember.userId,
        })
        .from(communityChannelMember)
        .where(
          and(
            inArray(communityChannelMember.channelId, channelIds!),
            eq(communityChannelMember.relation, "access"),
          ),
        )
    : [];
  const peersByChannel = new Map<string, string[]>();
  for (const m of memberRows) {
    const list = peersByChannel.get(m.channelId) ?? [];
    list.push(m.userId);
    peersByChannel.set(m.channelId, list);
  }

  const profileIds = rows
    .flatMap((r) => [
      r.requesterId,
      r.addresseeId,
      ...(peersByChannel.get(r.channelId) ?? []),
      r.needsOwnerApproval,
    ])
    .filter((id): id is string => !!id);
  const profiles = await loadProfiles(db, profileIds);
  const hiddenBotIds = rows.some((r) => r.status === "pending")
    ? await resolveHiddenBotIdsForViewer(
        db,
        viewerUserId,
        botCandidatesFromProfiles(profiles),
        { alwaysHideNonFriends: true },
      )
    : new Set<string>();

  for (const r of rows) {
    const peerIds = peersByChannel.get(r.channelId) ?? [];
    const approval = projectApproval(
      {
        id: r.fId,
        requesterId: r.requesterId,
        addresseeId: r.addresseeId,
        status: r.status,
        needsOwnerApproval: r.needsOwnerApproval,
      },
      viewerUserId,
      peerIds,
      profiles,
      hiddenBotIds,
    );
    if (approval) out.set(r.messageId, approval);
  }
  return out;
}
