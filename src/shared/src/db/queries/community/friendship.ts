import { eq, and, or, isNull, inArray, desc, sql, getTableColumns } from "drizzle-orm";
import {
  communityFriendship,
  communityUserProfile,
  communityMessage,
  communityChannelMember,
} from "../../community-schema";
import { user } from "../../schema";
import { communityBotBinding } from "../../community-machine-schema";
import type { Database } from "../..";
import { runBatch } from "../../batch";
import { alias } from "drizzle-orm/sqlite-core";
import { isAccepted, isBlocked as isBlockedStatus } from "../../../lib/friendship";
import { assertValidFriendshipTransition, type StoredFriendshipStatus } from "../../../community/state-machines";
import { WS_EVENTS } from "../../../community/ws-events";
import type {
  CommunityWsEvent,
  FriendApprovalPayload,
  FriendApprovalProfile,
} from "../../../community/ws-events";
import { communityMessageProfileIds } from "../../../community/resources";
import { getResourceProfiles } from "./user-profile"
import { createOrGetDM } from "./dm";
import { createMessage, listMessagesReferencingFriendship } from "./message";
import { nanoid } from "nanoid";
import { jsonTextSet } from "../json-set";
import { chunk, maxRowsPerInsert } from "../chunk";

function newFriendshipId(): string {
  return "fr_" + nanoid();
}

export type FriendshipBroadcast = { userId: string; event: CommunityWsEvent };

function nowIso(): string {
  return new Date().toISOString();
}

function bidirectionalPair(userA: string, userB: string) {
  return or(
    and(eq(communityFriendship.requesterId, userA), eq(communityFriendship.addresseeId, userB)),
    and(eq(communityFriendship.requesterId, userB), eq(communityFriendship.addresseeId, userA)),
  );
}

function friendAcceptBroadcast(friendship: { id: string; requesterId: string }): FriendshipBroadcast {
  return { userId: friendship.requesterId, event: { type: WS_EVENTS.FRIEND_ACCEPT, friendshipId: friendship.id } };
}

function friendRequestBroadcast(friendship: {
  id: string;
  requesterId: string;
  addresseeId: string;
  createdAt: string;
}): FriendshipBroadcast {
  return {
    userId: friendship.addresseeId,
    event: {
      type: WS_EVENTS.FRIEND_REQUEST,
      friendship: {
        id: friendship.id,
        requesterId: friendship.requesterId,
        addresseeId: friendship.addresseeId,
        status: "pending",
        createdAt: friendship.createdAt,
      },
    },
  };
}

// ─── Approval-card projection ────────────────────────────────────────────────

type ProfileWithFlags = FriendApprovalProfile & {
  isBot: boolean;
  ownerUserId: string | null;
};

async function loadProfiles(
  db: Database,
  ids: string[]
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
    })
    .from(user)
    .where(inArray(user.id, profileIds));
  return new Map(
    rows.map((r) => [
      r.id,
      {
        id: r.id,
        name: r.name,
        discriminator: r.discriminator,
        image: r.image,
        avatarVersion: r.avatarVersion,
        isBot: !!r.isBot,
        ownerUserId: r.ownerUserId,
      },
    ])
  );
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
    image: p.image,
    avatarVersion: p.avatarVersion,
  };
}

/**
 * Project the per-viewer `approval` payload for one friend-approval card.
 * `viewerId` is the human DM owner reading the card; `dmPeerIds` are the two
 * DM participants (owner + the owner's bot). Returns null if the friendship is
 * missing from `profiles` (defensive — should not happen for a stamped card).
 */
function projectApproval(
  friendship: {
    id: string;
    requesterId: string;
    addresseeId: string;
    status: string;
    needsOwnerApproval: string | null;
  },
  viewerId: string,
  dmPeerIds: string[],
  profiles: Map<string, ProfileWithFlags>
): FriendApprovalPayload | null {
  // The DM's bot peer is the participant that isn't the viewer.
  const botPeerId = dmPeerIds.find((id) => id !== viewerId) ?? viewerId;
  const botProfile = profiles.get(botPeerId);
  // The friendship's other party is whichever side isn't this DM's bot.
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
    } else if (friendship.needsOwnerApproval != null) {
      waitingOn = "other-owner";
      const p = profiles.get(friendship.needsOwnerApproval);
      waitingOnProfile = p ? toProfile(p) : null;
    } else {
      // Pending with no gate → J2 after owner approved: waiting on the human
      // addressee to accept.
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

async function loadApprovalMessageProfiles(db: Database, viewerId: string, authorId: string, approval: FriendApprovalPayload | undefined) {
  const requiredIds = communityMessageProfileIds([{ authorId, approval }]);
  const resourceProfiles = await getResourceProfiles(db, requiredIds, { kind: "viewer", viewerId, alwaysHideNonFriends: true });
  const byId = new Map(resourceProfiles.map((profile) => [profile.id, profile]));
  const authorProfile = byId.get(authorId);
  if (!authorProfile || requiredIds.some((id) => !byId.has(id))) {
    throw new Error("Approval message profile resource missing");
  }
  return { authorProfile, profiles: resourceProfiles };
}

/** Pending-state fallback content stored on a card message. */
function cardContent(otherName: string, botName: string): string {
  return `${otherName} wants to be friends with ${botName}. Approve?`;
}

async function createApprovalCardAndBroadcast(
  db: Database,
  friendship: CommunityFriendshipRow,
  ownerId: string,
  botId: string,
  otherId: string,
  opts: { authorKind: "human" | "bot"; skipBroadcastWhenMissingApproval?: boolean },
) {
  const dm = await createOrGetDM(db, { userId1: botId, userId2: ownerId });
  const profiles = await loadProfiles(db, [botId, otherId, ownerId, friendship.addresseeId]);
  const content = cardContent(profiles.get(otherId)?.name ?? "Someone", profiles.get(botId)?.name ?? "your bot");
  const msg = await createMessage(db, {
    authorKind: opts.authorKind,
    authorId: botId,
    channelId: dm.id,
    content,
    friendshipId: friendship.id,
  });
  const approval = projectApproval(friendship, ownerId, [botId, ownerId], profiles) ?? undefined;
  let broadcast: FriendshipBroadcast | undefined;
  if (approval || !opts.skipBroadcastWhenMissingApproval) {
    const { authorProfile, profiles: messageProfiles } = await loadApprovalMessageProfiles(db, ownerId, botId, approval);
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

async function buildCardUpdateBroadcasts(
  db: Database,
  friendship: {
    id: string;
    requesterId: string;
    addresseeId: string;
    status: string;
    needsOwnerApproval: string | null;
  }
): Promise<FriendshipBroadcast[]> {
  const refs = await listMessagesReferencingFriendship(db, friendship.id);
  if (refs.length === 0) return [];
  const profiles = await loadProfiles(db, [
    ...refs.flatMap((r) => r.peerUserIds),
    friendship.requesterId,
    friendship.addresseeId,
    ...(friendship.needsOwnerApproval ? [friendship.needsOwnerApproval] : []),
  ]);
  const broadcasts: FriendshipBroadcast[] = [];
  for (const ref of refs) {
    const ownerId = ref.peerUserIds.find((id) => !profiles.get(id)?.isBot);
    if (!ownerId) continue;
    const approval = projectApproval(friendship, ownerId, ref.peerUserIds, profiles);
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

import {
  SELF_BOT_FRIENDSHIP_PREFIX,
  isSelfBotFriendship,
} from "../../../constants";
export { SELF_BOT_FRIENDSHIP_PREFIX, isSelfBotFriendship };

type CommunityFriendshipRow = typeof communityFriendship.$inferSelect;

export async function findActive(
  db: Database,
  userA: string,
  userB: string,
): Promise<CommunityFriendshipRow | null> {
  const rows = await db
    .select()
    .from(communityFriendship)
    .where(and(inArray(communityFriendship.status, ["pending", "accepted", "blocked"]), bidirectionalPair(userA, userB)));
  return rows[0] ?? null;
}

/** Bot? owner? — the two flags `sendRequest` needs to compute the gate. */
async function loadBotFlags(
  db: Database,
  ids: string[]
): Promise<Map<string, { isBot: boolean; ownerUserId: string | null; name: string }>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const flagIds = jsonTextSet(db, unique);
  const rows = await db
    .select({
      id: user.id,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
      name: user.name,
    })
    .from(user)
    .where(inArray(user.id, flagIds));
  return new Map(
    rows.map((r) => [r.id, { isBot: !!r.isBot, ownerUserId: r.ownerUserId, name: r.name }])
  );
}

export type SendRequestOutcome =
  | { kind: "auto_accepted"; friendship: CommunityFriendshipRow; broadcasts: FriendshipBroadcast[]; supersededIds: string[] }
  | {
      kind: "created";
      friendship: CommunityFriendshipRow;
      cardMessage?: { id: string; authorId: string; content: string; createdAt: string; approval: FriendApprovalPayload };
      broadcasts: FriendshipBroadcast[];
      /** Ids of rows this request superseded — the route logs
       *  `BOT_FRIEND_REQUEST_SUPERSEDED` for each. Empty on a first request. */
      supersededIds: string[];
    };

export async function sendRequest(
  db: Database,
  data: { requesterId: string; addresseeId: string },
): Promise<SendRequestOutcome> {
  if (data.requesterId === data.addresseeId) {
    throw new Error("cannot friend yourself");
  }

  const existing = await findActive(db, data.requesterId, data.addresseeId);
  if (existing && isBlockedStatus(existing.status)) {
    throw new Error("blocked");
  }

  if (
    existing &&
    existing.status === "pending" &&
    existing.requesterId === data.addresseeId &&
    existing.addresseeId === data.requesterId &&
    existing.needsOwnerApproval == null
  ) {
    const [updated] = await db
      .update(communityFriendship)
      .set({ status: "accepted", resolvedAt: nowIso(), updatedAt: nowIso() })
      .where(and(eq(communityFriendship.id, existing.id), eq(communityFriendship.status, "pending")))
      .returning();
    if (updated) {
      return {
        kind: "auto_accepted",
        friendship: updated,
        supersededIds: [],
        broadcasts: [friendAcceptBroadcast(updated), ...(await buildCardUpdateBroadcasts(db, updated))],
      };
    }
  }

  const flags = await loadBotFlags(db, [data.requesterId, data.addresseeId]);
  const requester = flags.get(data.requesterId);
  const addressee = flags.get(data.addresseeId);
  const needsOwnerApproval = requester?.isBot
    ? requester.ownerUserId
    : addressee?.isBot
      ? addressee.ownerUserId
      : null;

  const supersededIds = existing && existing.status === "pending" ? [existing.id] : [];
  const supersedeStmt = db
    .update(communityFriendship)
    .set({ status: "superseded", resolvedAt: nowIso(), updatedAt: nowIso() })
    .where(and(inArray(communityFriendship.status, ["pending"]), bidirectionalPair(data.requesterId, data.addresseeId)));
  const insertStmt = db
    .insert(communityFriendship)
    .values({
      id: newFriendshipId(),
      requesterId: data.requesterId,
      addresseeId: data.addresseeId,
      status: "pending",
      needsOwnerApproval,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    })
    .returning();

  let inserted: CommunityFriendshipRow;
  try {
    const results = (await db.batch([supersedeStmt, insertStmt] as any)) as any[];
    inserted = (results[results.length - 1] as CommunityFriendshipRow[])[0]!;
  } catch (err) {
    const survivor = await findActive(db, data.requesterId, data.addresseeId);
    if (survivor && isAccepted(survivor.status)) throw new Error("already friends");
    if (survivor && survivor.status === "pending") throw new Error("friend request already sent");
    throw err;
  }

  const broadcasts: FriendshipBroadcast[] = [];
  for (const id of supersededIds) {
    const superseded = await getFriendship(db, id);
    if (superseded) broadcasts.push(...(await buildCardUpdateBroadcasts(db, superseded)));
  }

  if (needsOwnerApproval != null) {
    const botId = requester?.isBot && requester.ownerUserId === needsOwnerApproval ? data.requesterId : data.addresseeId;
    const otherId = botId === data.requesterId ? data.addresseeId : data.requesterId;
    const { msg, approval, broadcast } = await createApprovalCardAndBroadcast(db, inserted, needsOwnerApproval, botId, otherId, { authorKind: "bot" });
    if (broadcast) broadcasts.push(broadcast);
    return {
      kind: "created",
      friendship: inserted,
      cardMessage: approval
        ? { id: msg.id, authorId: botId, content: msg.content, createdAt: msg.createdAt, approval }
        : undefined,
      broadcasts,
      supersededIds,
    };
  }

  broadcasts.push(friendRequestBroadcast(inserted));
  return { kind: "created", friendship: inserted, broadcasts, supersededIds };
}

export type AcceptRequestResult =
  | { ok: false; reason: "not_pending" | "gated" }
  | { ok: true; friendship: CommunityFriendshipRow; broadcasts: FriendshipBroadcast[] };

export async function acceptRequest(
  db: Database,
  data: { friendshipId: string; actorId: string }
): Promise<AcceptRequestResult> {
  const row = await getFriendship(db, data.friendshipId);
  if (!row || row.status !== "pending") return { ok: false, reason: "not_pending" };
  if (row.needsOwnerApproval != null || row.addresseeId !== data.actorId) return { ok: false, reason: "gated" };

  assertValidFriendshipTransition("pending", "accepted");
  const rows = await db
    .update(communityFriendship)
    .set({ status: "accepted", resolvedAt: nowIso(), updatedAt: nowIso() })
    .where(and(eq(communityFriendship.id, data.friendshipId), eq(communityFriendship.status, "pending"), isNull(communityFriendship.needsOwnerApproval)))
    .returning();
  const updated = rows[0];
  if (!updated) return { ok: false, reason: "not_pending" };

  return {
    ok: true,
    friendship: updated,
    broadcasts: [friendAcceptBroadcast(updated), ...(await buildCardUpdateBroadcasts(db, updated))],
  };
}

async function transitionPendingStatus(
  db: Database,
  friendshipId: string,
  status: "denied" | "cancelled",
  ungatedOnly: boolean,
): Promise<{ row: CommunityFriendshipRow | null; broadcasts: FriendshipBroadcast[] }> {
  assertValidFriendshipTransition("pending", status);
  const rows = await db
    .update(communityFriendship)
    .set({ status, resolvedAt: nowIso(), updatedAt: nowIso() })
    .where(and(
      eq(communityFriendship.id, friendshipId),
      eq(communityFriendship.status, "pending"),
      ...(ungatedOnly ? [isNull(communityFriendship.needsOwnerApproval)] : []),
    ))
    .returning();
  const row = rows[0] ?? null;
  if (!row) return { row: null, broadcasts: [] };
  return { row, broadcasts: await buildCardUpdateBroadcasts(db, row) };
}

export async function rejectRequest(
  db: Database,
  friendshipId: string
): Promise<{ row: CommunityFriendshipRow | null; broadcasts: FriendshipBroadcast[] }> {
  return transitionPendingStatus(db, friendshipId, "denied", true);
}

export async function removeFriend(db: Database, friendshipId: string) {
  const rows = await db
    .delete(communityFriendship)
    .where(eq(communityFriendship.id, friendshipId))
    .returning();
  return rows[0]!;
}

export type BlockOutcome = {
  row: typeof communityFriendship.$inferSelect;
  removedFriendshipId: string | null;
  broadcasts: FriendshipBroadcast[];
};

export async function block(
  db: Database,
  data: { blockerId: string; targetId: string },
): Promise<BlockOutcome> {
  const existing = await findActive(db, data.blockerId, data.targetId);

  let removedFriendshipId: string | null = null;
  const broadcasts: FriendshipBroadcast[] = [];
  if (existing) {
    if (isBlockedStatus(existing.status)) {
      const rows = await db
        .update(communityFriendship)
        .set({ updatedAt: new Date().toISOString() })
        .where(eq(communityFriendship.id, existing.id))
        .returning();
      return { row: rows[0]!, removedFriendshipId: null, broadcasts: [] };
    }
    if (existing.status === "pending") {
      const rows = await db
        .update(communityFriendship)
        .set({ status: "cancelled", resolvedAt: nowIso(), updatedAt: nowIso() })
        .where(eq(communityFriendship.id, existing.id))
        .returning();
      const cancelled = rows[0];
      if (cancelled) broadcasts.push(...(await buildCardUpdateBroadcasts(db, cancelled)));
    } else {
      await db.delete(communityFriendship).where(eq(communityFriendship.id, existing.id));
      removedFriendshipId = existing.id;
    }
  }

  const rows = await db
    .insert(communityFriendship)
    .values({
      requesterId: data.blockerId,
      addresseeId: data.targetId,
      status: "blocked",
      blockerId: data.blockerId,
    })
    .returning();
  return { row: rows[0]!, removedFriendshipId, broadcasts };
}

export async function unblock(
  db: Database,
  data: { blockerId: string; targetId: string }
) {
  const rows = await db
    .delete(communityFriendship)
    .where(and(
      eq(communityFriendship.status, "blocked"),
      eq(communityFriendship.blockerId, data.blockerId),
      bidirectionalPair(data.blockerId, data.targetId),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function listFriends(db: Database, userId: string) {
  const friendSelect = {
    id: communityFriendship.id,
    friendUserId: sql<string>`${user.id}`.as("friend_user_id"),
    friendName: user.name,
    friendEmail: user.email,
    friendImage: user.image,
    friendAvatarVersion: user.avatarVersion,
    friendDiscriminator: user.discriminator,
    statusEmoji: communityUserProfile.statusEmoji,
    statusText: communityUserProfile.statusText,
  };
  const sideQuery = (selfCol: typeof communityFriendship.requesterId | typeof communityFriendship.addresseeId, peerCol: typeof communityFriendship.requesterId | typeof communityFriendship.addresseeId) =>
    db
      .select(friendSelect)
      .from(communityFriendship)
      .innerJoin(user, eq(user.id, peerCol))
      .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
      .where(and(eq(selfCol, userId), eq(communityFriendship.status, "accepted"), isNull(user.deletedAt)));
  const [asRequester, asAddressee, ownBots] = await runBatch(db, [
    sideQuery(communityFriendship.requesterId, communityFriendship.addresseeId),
    sideQuery(communityFriendship.addresseeId, communityFriendship.requesterId),
    db
      .select({
        botUserId: user.id,
        botName: user.name,
        botEmail: user.email,
        botImage: user.image,
        botAvatarVersion: user.avatarVersion,
        botDiscriminator: user.discriminator,
        statusEmoji: communityUserProfile.statusEmoji,
        statusText: communityUserProfile.statusText,
      })
      .from(user)
      .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
      .where(and(eq(user.ownerUserId, userId), eq(user.isBot, true), isNull(user.deletedAt))),
  ]);
  const ownBotRows = ownBots.map((b) => ({
    id: SELF_BOT_FRIENDSHIP_PREFIX + b.botUserId,
    friendUserId: b.botUserId,
    friendName: b.botName,
    friendEmail: b.botEmail,
    friendImage: b.botImage,
    friendAvatarVersion: b.botAvatarVersion,
    friendDiscriminator: b.botDiscriminator,
    statusEmoji: b.statusEmoji,
    statusText: b.statusText,
  }));

  return [...asRequester, ...asAddressee, ...ownBotRows];
}

export async function getFriendUserIds(db: Database, userId: string): Promise<string[]> {
  const [rows, selfBotRows] = await Promise.all([
    db
      .select({ requesterId: communityFriendship.requesterId, addresseeId: communityFriendship.addresseeId })
      .from(communityFriendship)
      .where(and(
        eq(communityFriendship.status, "accepted"),
        or(eq(communityFriendship.requesterId, userId), eq(communityFriendship.addresseeId, userId)),
      )),
    db
      .select({ id: user.id, ownerUserId: user.ownerUserId })
      .from(user)
      .where(and(eq(user.id, userId), eq(user.isBot, true), isNull(user.deletedAt)))
      .union(
        db
          .select({ id: sql<string>`${user.id}`, ownerUserId: sql<string | null>`${user.ownerUserId}` })
          .from(sql`${user} indexed by idx_user_ownerUserId_isBot`)
          .where(and(eq(user.ownerUserId, userId), eq(user.isBot, true), isNull(user.deletedAt)))
      ),
  ]);
  const friendIds = rows.map((r) => (r.requesterId === userId ? r.addresseeId : r.requesterId));
  const selfBotIds = selfBotRows
    .map((r) => (r.id === userId ? r.ownerUserId : r.id))
    .filter((id): id is string => !!id);

  const otherSideIds = selfBotIds.filter((id) => id !== userId);
  if (otherSideIds.length === 0) return [...new Set([...friendIds, ...selfBotIds])];
  const liveOthers = await db
    .select({ id: user.id })
    .from(user)
    .where(and(inArray(user.id, jsonTextSet(db, [...new Set(otherSideIds)])), isNull(user.deletedAt)));
  const liveOtherSet = new Set(liveOthers.map((r) => r.id));
  return [...new Set([...friendIds, ...selfBotIds.filter((id) => liveOtherSet.has(id))])];
}

export async function areFriends(
  db: Database,
  userA: string,
  userB: string
): Promise<boolean> {
  const [selfBotRows, rows] = await runBatch(db, [
    db
      .select({ id: user.id })
      .from(user)
      .where(and(
        eq(user.isBot, true),
        or(and(eq(user.id, userA), eq(user.ownerUserId, userB)), and(eq(user.id, userB), eq(user.ownerUserId, userA))),
      ))
      .limit(1),
    db
      .select({ id: communityFriendship.id })
      .from(communityFriendship)
      .where(and(eq(communityFriendship.status, "accepted"), bidirectionalPair(userA, userB)))
      .limit(1),
  ]);
  return selfBotRows.length > 0 || rows.length > 0;
}

export async function getFriendship(db: Database, friendshipId: string) {
  const rows = await db
    .select()
    .from(communityFriendship)
    .where(eq(communityFriendship.id, friendshipId));
  return rows[0] ?? null;
}

export async function isBlocked(
  db: Database,
  userId1: string,
  userId2: string
) {
  const rows = await db
    .select()
    .from(communityFriendship)
    .where(and(eq(communityFriendship.status, "blocked"), bidirectionalPair(userId1, userId2)));
  return rows.length > 0;
}

export async function listBlocked(db: Database, userId: string) {
  const blockedSelect = {
    id: communityFriendship.id,
    blockedUserId: sql<string>`${user.id}`.as("blocked_user_id"),
    blockedName: user.name,
    blockedImage: user.image,
    blockedAvatarVersion: user.avatarVersion,
  };
  const sideQuery = (selfCol: typeof communityFriendship.requesterId | typeof communityFriendship.addresseeId, peerCol: typeof communityFriendship.requesterId | typeof communityFriendship.addresseeId) =>
    db
      .select(blockedSelect)
      .from(communityFriendship)
      .innerJoin(user, eq(user.id, peerCol))
      .where(and(eq(selfCol, userId), eq(communityFriendship.status, "blocked"), eq(communityFriendship.blockerId, userId)));
  const [asRequester, asAddressee] = await runBatch(db, [
    sideQuery(communityFriendship.requesterId, communityFriendship.addresseeId),
    sideQuery(communityFriendship.addresseeId, communityFriendship.requesterId),
  ]);
  return [...asRequester, ...asAddressee];
}

/**
 * The friend page's pending buckets for a human viewer. Direction-aware, one
 * row shape everywhere (no `source` tag). Every row carries
 * `needsOwnerApproval` so the UI can branch (actionable vs "Waiting on <owner>"
 * chip).
 *
 * - incoming: act-on-me rows — `addresseeId=viewer AND status=pending AND
 *   needsOwnerApproval IS NULL`. A bot→human request only surfaces here once
 *   the requester's owner has approved (target-consent guardrail).
 * - outgoing: `requesterId=viewer AND status=pending`, PLUS the outgoing
 *   pendings of the viewer's own bots (`requesterId IN (viewer's bots)`), so a
 *   bot's request is legible without opening the DM.
 *
 * Rows gated purely on the viewer as another party's owner
 * (`needsOwnerApproval=viewer`, requester not one of the viewer's bots) are
 * decided via the DM approval card, not the pending page, so they are not
 * queried here.
 */
export async function checkFriendshipRelationsBatch(
  db: Database,
  actorId: string,
  targetIds: readonly string[],
) {
  type UserRow = typeof user.$inferSelect;
  const uniqueTargetIds = [...new Set(targetIds.filter((id) => id.length > 0 && id !== actorId))];
  if (uniqueTargetIds.length === 0) {
    return {
      actor: null as UserRow | null,
      usersById: new Map<string, UserRow>(),
      blockedTargetIds: new Set<string>(),
      acceptedTargetIds: new Set<string>(),
    };
  }
  const allUserIds = [...new Set([actorId, ...uniqueTargetIds])];
  const [userRows, asRequesterRows, asAddresseeRows] = await runBatch(db, [
    db.select(getTableColumns(user)).from(user).where(inArray(user.id, jsonTextSet(db, allUserIds))),
    db.select({ peerId: communityFriendship.addresseeId, status: communityFriendship.status })
      .from(communityFriendship)
      .where(and(eq(communityFriendship.requesterId, actorId), inArray(communityFriendship.status, ["accepted", "blocked"]), inArray(communityFriendship.addresseeId, jsonTextSet(db, uniqueTargetIds)))),
    db.select({ peerId: communityFriendship.requesterId, status: communityFriendship.status })
      .from(communityFriendship)
      .where(and(eq(communityFriendship.addresseeId, actorId), inArray(communityFriendship.status, ["accepted", "blocked"]), inArray(communityFriendship.requesterId, jsonTextSet(db, uniqueTargetIds)))),
  ]);
  const usersById = new Map(userRows.map((row) => [row.id, row]));
  const actor = usersById.get(actorId) ?? null;
  const blockedTargetIds = new Set<string>();
  const acceptedTargetIds = new Set<string>();
  for (const row of [...asRequesterRows, ...asAddresseeRows]) {
    if (row.status === "blocked") blockedTargetIds.add(row.peerId);
    else if (row.status === "accepted") acceptedTargetIds.add(row.peerId);
  }
  for (const targetId of uniqueTargetIds) {
    const target = usersById.get(targetId);
    if (target && ((target.isBot && target.ownerUserId === actorId) || (actor?.isBot && actor.ownerUserId === targetId))) {
      acceptedTargetIds.add(targetId);
    }
  }
  return { actor, usersById, blockedTargetIds, acceptedTargetIds };
}

export async function listPending(db: Database, userId: string) {
  const ownBot = alias(user, "pending_own_bot");
  const rowProjection = {
    id: communityFriendship.id,
    userId: sql<string>`${user.id}`.as("peer_user_id"),
    name: user.name,
    image: user.image,
    avatarVersion: user.avatarVersion,
    createdAt: communityFriendship.createdAt,
    needsOwnerApproval: communityFriendship.needsOwnerApproval,
    requesterId: communityFriendship.requesterId,
  } as const;

  const [incoming, ownOutgoing, botOutgoing] = await runBatch(db, [
    db
      .select(rowProjection)
      .from(communityFriendship)
      .innerJoin(user, eq(user.id, communityFriendship.requesterId))
      .where(
        and(
          eq(communityFriendship.addresseeId, userId),
          eq(communityFriendship.status, "pending"),
          isNull(communityFriendship.needsOwnerApproval)
        )
      ),
    db
      .select(rowProjection)
      .from(communityFriendship)
      .innerJoin(user, eq(user.id, communityFriendship.addresseeId))
      .where(
        and(
          eq(communityFriendship.requesterId, userId),
          eq(communityFriendship.status, "pending")
        )
      ),
    db
      .select(rowProjection)
      .from(ownBot)
      .innerJoin(
        communityFriendship,
        and(
          eq(communityFriendship.requesterId, ownBot.id),
          eq(communityFriendship.status, "pending")
        )
      )
      .innerJoin(user, eq(user.id, communityFriendship.addresseeId))
      .where(and(eq(ownBot.ownerUserId, userId), eq(ownBot.isBot, true), isNull(ownBot.deletedAt))),
  ]);

  const seen = new Set<string>();
  const merged: Array<
    (typeof incoming)[number] & { kind: "incoming" | "outgoing" }
  > = [];
  for (const r of incoming) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    merged.push({ ...r, kind: "incoming" });
  }
  for (const r of [...ownOutgoing, ...botOutgoing]) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    merged.push({ ...r, kind: "outgoing" });
  }
  return merged;
}

/**
 * Incoming friend requests the viewer can act on immediately. This is kept
 * separate from `listPending`: Inbox must not perform the own-bot lookup or
 * include outgoing and owner-gated rows from the Friends aggregate.
 */
export function listActionableIncomingRequests(db: Database, userId: string) {
  return db
    .select({
      id: communityFriendship.id,
      userId: communityFriendship.requesterId,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      createdAt: communityFriendship.createdAt,
    })
    .from(communityFriendship)
    .innerJoin(user, eq(user.id, communityFriendship.requesterId))
    .where(
      and(
        eq(communityFriendship.addresseeId, userId),
        eq(communityFriendship.status, "pending"),
        isNull(communityFriendship.needsOwnerApproval)
      )
    )
    .orderBy(desc(communityFriendship.createdAt), desc(communityFriendship.id));
}

// ─── Owner decision (approve / deny) ─────────────────────────────────────────

export type OwnerDecisionResult =
  | { ok: false; reason: "forbidden" | "already_resolved" }
  | { ok: true; friendship: CommunityFriendshipRow; broadcasts: FriendshipBroadcast[] };

export async function ownerDecideOnRow(
  db: Database,
  data: { friendshipId: string; actorId: string; decision: "approve" | "deny" }
): Promise<OwnerDecisionResult> {
  const row = await getFriendship(db, data.friendshipId);
  if (!row) return { ok: false, reason: "already_resolved" };
  if (row.needsOwnerApproval !== data.actorId) return { ok: false, reason: "forbidden" };

  const flags = await loadBotFlags(db, [row.requesterId, row.addresseeId]);
  const requesterIsBot = !!flags.get(row.requesterId)?.isBot;
  const addresseeIsBot = !!flags.get(row.addresseeId)?.isBot;
  const addresseeOwner = flags.get(row.addresseeId)?.ownerUserId ?? null;

  if (data.decision === "deny") {
    const updated = await casTransition(db, data.friendshipId, data.actorId, {
      status: "denied",
      resolvedAt: nowIso(),
      needsOwnerApproval: null,
    });
    if (!updated) return { ok: false, reason: "already_resolved" };
    return { ok: true, friendship: updated, broadcasts: await buildCardUpdateBroadcasts(db, updated) };
  }

  if (requesterIsBot && addresseeIsBot) {
    if (row.requesterId && flags.get(row.requesterId)?.ownerUserId === data.actorId) {
      const updated = await casTransition(db, data.friendshipId, data.actorId, { needsOwnerApproval: addresseeOwner });
      if (!updated) return { ok: false, reason: "already_resolved" };
      const broadcasts: FriendshipBroadcast[] = [];
      if (addresseeOwner) {
        const { broadcast } = await createApprovalCardAndBroadcast(db, updated, addresseeOwner, row.addresseeId, row.requesterId, { authorKind: "bot", skipBroadcastWhenMissingApproval: true });
        if (broadcast) broadcasts.push(broadcast);
      }
      broadcasts.push(...(await buildCardUpdateBroadcasts(db, updated)));
      return { ok: true, friendship: updated, broadcasts };
    }
    const updated = await casTransition(db, data.friendshipId, data.actorId, {
      status: "accepted",
      resolvedAt: nowIso(),
      needsOwnerApproval: null,
    });
    if (!updated) return { ok: false, reason: "already_resolved" };
    return { ok: true, friendship: updated, broadcasts: await buildCardUpdateBroadcasts(db, updated) };
  }

  if (requesterIsBot && !addresseeIsBot) {
    const updated = await casTransition(db, data.friendshipId, data.actorId, { needsOwnerApproval: null });
    if (!updated) return { ok: false, reason: "already_resolved" };
    return {
      ok: true,
      friendship: updated,
      broadcasts: [friendRequestBroadcast(updated), ...(await buildCardUpdateBroadcasts(db, updated))],
    };
  }

  const updated = await casTransition(db, data.friendshipId, data.actorId, {
    status: "accepted",
    resolvedAt: nowIso(),
    needsOwnerApproval: null,
  });
  if (!updated) return { ok: false, reason: "already_resolved" };
  return {
    ok: true,
    friendship: updated,
    broadcasts: [friendAcceptBroadcast(updated), ...(await buildCardUpdateBroadcasts(db, updated))],
  };
}

async function casTransition(
  db: Database,
  friendshipId: string,
  actorId: string,
  set: Partial<{
    status: StoredFriendshipStatus;
    resolvedAt: string;
    needsOwnerApproval: string | null;
  }>
): Promise<CommunityFriendshipRow | null> {
  if (set.status !== undefined) assertValidFriendshipTransition("pending", set.status);
  const rows = await db
    .update(communityFriendship)
    .set({ ...set, updatedAt: nowIso() })
    .where(and(
      eq(communityFriendship.id, friendshipId),
      eq(communityFriendship.status, "pending"),
      eq(communityFriendship.needsOwnerApproval, actorId),
    ))
    .returning();
  return rows[0] ?? null;
}

export async function cancelPendingRequest(
  db: Database,
  friendshipId: string
): Promise<{ row: CommunityFriendshipRow | null; broadcasts: FriendshipBroadcast[] }> {
  return transitionPendingStatus(db, friendshipId, "cancelled", false);
}

export async function ensureNewSiblingBotFriendships(db: Database, ownerId: string, newBotIds: readonly string[]) {
  if (!newBotIds.length) return;
  const siblings = await db.select({ id: user.id }).from(user).innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id)).where(and(eq(user.ownerUserId, ownerId), eq(user.isBot, true), isNull(user.deletedAt)));
  const ids = siblings.map((bot) => bot.id);
  const created = new Set(newBotIds);
  if (!ids.some((id) => created.has(id))) return;
  const existing = await db.select({ requesterId: communityFriendship.requesterId, addresseeId: communityFriendship.addresseeId }).from(communityFriendship).where(and(
    inArray(communityFriendship.requesterId, jsonTextSet(db, ids)),
    inArray(communityFriendship.addresseeId, jsonTextSet(db, ids)),
    inArray(communityFriendship.status, ["pending", "accepted", "blocked"]),
  ));
  const connected = new Set(existing.map((pair) => [pair.requesterId, pair.addresseeId].sort().join(":")));
  const now = nowIso();
  const rows: (typeof communityFriendship.$inferInsert)[] = [];
  for (const [index, a] of ids.entries()) for (const b of ids.slice(index + 1)) {
    if ((!created.has(a) && !created.has(b)) || connected.has([a, b].sort().join(":"))) continue;
    rows.push({ id: newFriendshipId(), requesterId: a, addresseeId: b, status: "accepted", needsOwnerApproval: null, resolvedAt: now, createdAt: now, updatedAt: now });
  }
  if (!rows.length) return;
  const paramsPerRow = db.insert(communityFriendship).values(rows[0]!).onConflictDoNothing().toSQL().params.length;
  const [first, ...rest] = chunk(rows, maxRowsPerInsert(paramsPerRow)).map((part) => db.insert(communityFriendship).values(part).onConflictDoNothing());
  if (first !== undefined) await db.batch([first, ...rest]);
}

export type EnsureSiblingResult =
  | { blocked: true }
  | { blocked: false; friendshipId: string; wasCreated: boolean };

export async function ensureSiblingBotFriendship(
  db: Database,
  data: { botA: string; botB: string }
): Promise<EnsureSiblingResult> {
  const flags = await loadBotFlags(db, [data.botA, data.botB]);
  const a = flags.get(data.botA);
  const b = flags.get(data.botB);
  if (!a?.isBot || !b?.isBot || !a.ownerUserId || a.ownerUserId !== b.ownerUserId) {
    throw new Error("ensureSiblingBotFriendship: parties must be sibling bots");
  }

  const existing = await findActive(db, data.botA, data.botB);
  if (existing) {
    return isBlockedStatus(existing.status)
      ? { blocked: true }
      : { blocked: false, friendshipId: existing.id, wasCreated: false };
  }

  let fallbackId = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const id = newFriendshipId();
    if (attempt === 0) fallbackId = id;
    const inserted = await db
      .insert(communityFriendship)
      .values({
        id,
        requesterId: data.botA,
        addresseeId: data.botB,
        status: "accepted",
        needsOwnerApproval: null,
        resolvedAt: nowIso(),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      })
      .onConflictDoNothing()
      .returning();
    if (inserted[0]) return { blocked: false, friendshipId: inserted[0].id, wasCreated: true };
    const survivor = await findActive(db, data.botA, data.botB);
    if (survivor) {
      return isBlockedStatus(survivor.status)
        ? { blocked: true }
        : { blocked: false, friendshipId: survivor.id, wasCreated: false };
    }
  }
  return { blocked: false, friendshipId: fallbackId, wasCreated: false };
}

export type AgentFriendPeerRow = {
  friendshipId: string;
  peerUserId: string;
  name: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
  aboutMe: string | null;
  statusEmoji: string | null;
  statusText: string | null;
};

export type AgentFriendBuckets = {
  accepted: AgentFriendPeerRow[];
  pendingOutgoing: AgentFriendPeerRow[];
  pendingIncoming: AgentFriendPeerRow[];
};

export async function listAgentFriends(
  db: Database,
  botUserId: string
): Promise<AgentFriendBuckets> {
  const peerSelect = {
    friendshipId: communityFriendship.id,
    peerUserId: sql<string>`${user.id}`.as("peer_user_id"),
    name: user.name,
    discriminator: user.discriminator,
    image: user.image,
    avatarVersion: user.avatarVersion,
    aboutMe: communityUserProfile.aboutMe,
    statusEmoji: communityUserProfile.statusEmoji,
    statusText: communityUserProfile.statusText,
  } as const;
  const bucketQuery = (
    selfCol: typeof communityFriendship.requesterId | typeof communityFriendship.addresseeId,
    peerCol: typeof communityFriendship.requesterId | typeof communityFriendship.addresseeId,
    status: "accepted" | "pending",
    ungatedOnly = false,
  ) =>
    db
      .select(peerSelect)
      .from(communityFriendship)
      .innerJoin(user, eq(user.id, peerCol))
      .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
      .where(and(
        eq(selfCol, botUserId),
        eq(communityFriendship.status, status),
        ...(ungatedOnly ? [isNull(communityFriendship.needsOwnerApproval)] : []),
        isNull(user.deletedAt),
      ));

  const [acceptedAsRequester, acceptedAsAddressee, pendingOutgoing, pendingIncoming] = await runBatch(db, [
    bucketQuery(communityFriendship.requesterId, communityFriendship.addresseeId, "accepted"),
    bucketQuery(communityFriendship.addresseeId, communityFriendship.requesterId, "accepted"),
    bucketQuery(communityFriendship.requesterId, communityFriendship.addresseeId, "pending"),
    bucketQuery(communityFriendship.addresseeId, communityFriendship.requesterId, "pending", true),
  ]);

  return {
    accepted: [...acceptedAsRequester, ...acceptedAsAddressee],
    pendingOutgoing,
    pendingIncoming,
  };
}

// ─── DM approval-card hydration ──────────────────────────────────────────────

/**
 * Given DM message ids and the viewer, return the per-message `approval`
 * projection for any message stamped with a `friendshipId`. Messages without a
 * back-ref (or whose friendship was hard-deleted → FK null) are omitted.
 */
export async function hydrateApprovalsForDmMessages(
  db: Database,
  dmMessageIds: string[],
  viewerUserId: string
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
      eq(communityFriendship.id, communityMessage.friendshipId)
    )
    .where(inArray(communityMessage.id, messageIds));

  // Resolve each card message's DM-channel peers (relation='access' members).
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
            eq(communityChannelMember.relation, "access")
          )
        )
    : [];
  const peersByChannel = new Map<string, string[]>();
  for (const m of memberRows) {
    const list = peersByChannel.get(m.channelId) ?? [];
    list.push(m.userId);
    peersByChannel.set(m.channelId, list);
  }

  const profileIds = rows.flatMap((r) => [
    r.requesterId,
    r.addresseeId,
    ...(peersByChannel.get(r.channelId) ?? []),
    r.needsOwnerApproval,
  ]).filter((id): id is string => !!id);
  const profiles = await loadProfiles(db, profileIds);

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
      profiles
    );
    if (approval) out.set(r.messageId, approval);
  }
  return out;
}
