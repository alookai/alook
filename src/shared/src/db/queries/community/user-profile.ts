import { CommunityResourceProfileSchema, canonicalCommunityUserImage } from "../../../community/resources"
import { getUsersByIds } from "../user"
import { D1_MAX_IN_PARAMS, queryInChunks } from "../chunk";
import { and, inArray, eq, isNotNull, isNull, or } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { communityBotBinding } from "../../community-machine-schema";
import { communityUserProfile } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { formatHandle } from "../../../lib/discriminator";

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

/**
 * One-read public profile projection for another user's ProfileCard.
 *
 * The target, optional profile row, and (for bots) live owner identity are
 * joined in one query so the profile route does not add a serial owner lookup.
 * A bot whose target or owner is soft-deleted does not resolve. Ownership is
 * derived in SQL from the authenticated viewer id; the returned DTO exposes
 * only the owner's public navigation identity, never the internal ownership
 * field or email.
 */
export async function getPublicProfileForViewer(
  db: Database,
  targetUserId: string,
  viewerUserId: string
): Promise<PublicProfileForViewer | null> {
  const target = alias(user, "profile_target");
  const owner = alias(user, "profile_owner");
  const rows = await db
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
    .leftJoin(
      owner,
      and(eq(owner.id, target.ownerUserId), isNull(owner.deletedAt))
    )
    .where(
      and(
        eq(target.id, targetUserId),
        isNull(target.deletedAt),
        or(eq(target.isBot, false), isNotNull(owner.id))
      )
    )
    .limit(1);

  const row = rows[0];
  if (!row) return null;

  const identity: PublicProfileIdentity = row.isBot
    ? {
        kind: "bot",
        runtime: row.runtime ?? null,
        ownerProfile: {
          id: row.ownerId!,
          handle: formatHandle(row.ownerName!, row.ownerDiscriminator!),
        },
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
    db.select().from(communityUserProfile).where(inArray(communityUserProfile.userId, ids))
  );
}

export async function getProfile(db: Database, userId: string) {
  const rows = await db
    .select()
    .from(communityUserProfile)
    .where(eq(communityUserProfile.userId, userId));
  return rows[0] ?? null;
}

export async function updateProfile(
  db: Database,
  userId: string,
  data: {
    aboutMe?: string;
    bannerColor?: string | null;
    statusEmoji?: string | null;
    statusText?: string | null;
  }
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
        ...(data.bannerColor !== undefined
          ? { bannerColor: data.bannerColor }
          : {}),
        ...(data.statusEmoji !== undefined
          ? { statusEmoji: data.statusEmoji }
          : {}),
        ...(data.statusText !== undefined
          ? { statusText: data.statusText }
          : {}),
      },
    })
    .returning();
  return row!;
}

/**
 * Atomically update a bot's public bio (`community_user_profile.about_me`) and
 * mirror it to `community_bot_binding.instruction` for zero-downtime rollout
 * safety. Preserves existing banner and custom status fields on conflict.
 */
export async function updateBotProfileAboutMe(
  db: Database,
  botId: string,
  aboutMe: string,
) {
  const upsertProfile = db
    .insert(communityUserProfile)
    .values({
      userId: botId,
      aboutMe,
      bannerColor: null,
      statusEmoji: null,
      statusText: "",
    })
    .onConflictDoUpdate({
      target: communityUserProfile.userId,
      set: { aboutMe },
    })
    .returning();
  const mirrorInstruction = db
    .update(communityBotBinding)
    .set({ instruction: aboutMe })
    .where(eq(communityBotBinding.userId, botId));
  const results = (await db.batch([upsertProfile, mirrorInstruction] as any)) as unknown as [
    Array<typeof communityUserProfile.$inferSelect>,
    unknown,
  ];
  return results[0]![0]!;
}


export async function getResourceProfiles(db: Database, userIds: readonly string[]) {
  const uniqueIds = [...new Set(userIds)]
  if (uniqueIds.length === 0) return []
  const [users, profileRows] = await Promise.all([
    getUsersByIds(db, uniqueIds),
    getProfilesByUserIds(db, uniqueIds),
  ])
  const profiles = new Map(profileRows.map(row => [row.userId, row]))
  return users.map(row => CommunityResourceProfileSchema.parse({
    id: row.id, name: row.name, discriminator: row.discriminator,
    ...(profiles.has(row.id) ? { aboutMe: profiles.get(row.id)!.aboutMe, bannerColor: profiles.get(row.id)!.bannerColor, statusEmoji: profiles.get(row.id)!.statusEmoji, statusText: profiles.get(row.id)!.statusText } : {}),
    avatar: canonicalCommunityUserImage(row.id, row.image, row.avatarVersion), avatarVersion: row.avatarVersion,
  }))
}
