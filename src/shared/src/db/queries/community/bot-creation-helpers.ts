import { sql, type SQL } from "drizzle-orm";
import { communityBotBinding } from "../../community-machine-schema";
import { communityUserProfile } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { communityBotSyntheticEmail } from "../../../constants";
import { isUniqueConstraintError } from "../../../lib/db-errors";
import type { ReasoningEffort } from "../../../runtime-config";
import type { StoredBotProfileOwnerAuth } from "../../../contracts/owner-auth-contract";

export class BotIdConflictError extends Error {
  readonly code = "BOT_ID_CONFLICT";
  override readonly name = "BotIdConflictError";

  constructor(botId: string) {
    super(`Bot ID already exists: ${botId}`);
  }
}

export function isBotIdUniqueConflict(err: unknown): boolean {
  return (
    isUniqueConstraintError(err, ["user.id"]) ||
    isUniqueConstraintError(err, ["user.email"]) ||
    /PRIMARY KEY.*user\.id/i.test(err instanceof Error ? err.message : String(err))
  );
}

export type CreateBotInput = {
  botId?: string;
  ownerId: string;
  name: string;
  description?: string;
  machineId: string;
  runtime: string;
  image?: string | null;
  modelName?: string | null;
  reasoningEffort?: ReasoningEffort | null;
  allowRemoteMachines?: boolean;
  profileOwnerAuth?: StoredBotProfileOwnerAuth | null;
};

/**
 * Atomic bot creation. Three statements:
 *   1. INSERT `user` (isBot=true, ownerUserId, synthetic email, image).
 *   2. INSERT `community_bot_binding` (machineId + runtime).
 *   3. INSERT `community_user_profile` (aboutMe = description).
 *
 * Batched so all commit or none. `withUniqueDiscriminator` wraps the WHOLE
 * batch (not just statement 1) — a discriminator collision retries all three
 * statements together so the binding/profile rows always land alongside the
 * user row that actually won the discriminator. Returns the bot row.
 */
export function buildBotCreationStatements(
  db: Database,
  data: CreateBotInput,
  identity: { botId: string; discriminator: string; nowIso: string },
  guard?: SQL,
) {
  const { botId, discriminator, nowIso } = identity;
  const description = data.description ?? "";
  return [
    db.insert(user).values({
      id: botId,
      name: guard ? sql<string>`CASE WHEN ${guard} THEN ${data.name} ELSE NULL END` : data.name,
      email: communityBotSyntheticEmail(botId),
      emailVerified: true,
      image: data.image ?? null,
      isBot: true,
      ownerUserId: data.ownerId,
      discriminator,
      createdAt: nowIso,
      updatedAt: nowIso,
    }),
    db.insert(communityBotBinding).values({
      userId: botId,
      machineId: data.machineId,
      runtime: data.runtime,
      modelName: data.modelName ?? null,
      reasoningEffort: data.reasoningEffort ?? null,
      allowRemoteMachines: data.allowRemoteMachines ?? true,
      ...(data.profileOwnerAuth !== undefined ? { profileOwnerAuth: data.profileOwnerAuth } : {}),
      createdAt: nowIso,
    }),
    db.insert(communityUserProfile).values({ userId: botId, aboutMe: description })
      .onConflictDoUpdate({ target: communityUserProfile.userId, set: { aboutMe: description } }),
  ];
}
