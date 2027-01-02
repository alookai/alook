import { and, eq, inArray, isNull, ne, sql, type SQLWrapper } from "drizzle-orm";
import { user } from "../../schema";
import { communityFriendship } from "../../community-schema";
import { communityBotBinding, communityMachine } from "../../community-machine-schema";
import type { Database } from "../..";
import {
  extractMachineE2eePubKey,
  extractMachineHostFingerprint,
} from "../../../contracts/remote-clones-contract";
import {
  extractMachineOwnerSecurity,
  type OwnerAuthEnvelope,
  type OwnerMachineSecurityMetadata,
  type StoredBotProfileOwnerAuth,
} from "../../../contracts/owner-auth-contract";
import type { ReasoningEffort } from "../../../runtime-config";
import {
  CommunityMachineRuntimeSchema,
  type CommunityMachineRuntime,
} from "../../../schemas";

export async function listOwnedBotIdentities(
  db: Database,
  ownerId: string,
): Promise<Array<{ id: string; name: string; image: string | null; avatarVersion: number }>> {
  return db
    .select({
      id: user.id,
      name: user.name,
      image: user.image,
      avatarVersion: user.avatarVersion,
    })
    .from(user)
    .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .innerJoin(communityMachine, eq(communityMachine.id, communityBotBinding.machineId))
    .where(and(eq(user.isBot, true), eq(user.ownerUserId, ownerId), isNull(user.deletedAt)));
}

export async function listAllowedRemoteBotIdsForMachine(
  db: Database,
  ownerUserId: string,
  machineId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(
      and(
        eq(user.ownerUserId, ownerUserId),
        eq(user.isBot, true),
        isNull(user.deletedAt),
        eq(communityBotBinding.isActive, true),
        eq(communityBotBinding.allowRemoteMachines, true),
        ne(communityBotBinding.machineId, machineId),
      ),
    );
  return rows.map((row) => row.id);
}

export function selectOwnerScopedBotIds(
  db: Database,
  botId: string,
  ownerId: string,
  opts?: { includeDeleted?: boolean },
) {
  return db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.id, botId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true),
        ...(opts?.includeDeleted ? [] : [isNull(user.deletedAt)]),
      ),
    );
}

export function buildSoftDeleteBotFriendshipStatements(
  db: Database,
  ownerScopedIds: SQLWrapper,
) {
  return [
    db
      .delete(communityFriendship)
      .where(eq(communityFriendship.requesterId, sql`(${ownerScopedIds})`)),
    db
      .delete(communityFriendship)
      .where(eq(communityFriendship.addresseeId, sql`(${ownerScopedIds})`)),
  ] as const;
}

export async function updateBotAllowRemoteMachines(
  db: Database,
  botId: string,
  ownerId: string,
  allowRemoteMachines: boolean,
): Promise<boolean> {
  const ownerScopedIds = selectOwnerScopedBotIds(db, botId, ownerId);
  const rows = await db
    .update(communityBotBinding)
    .set({ allowRemoteMachines })
    .where(inArray(communityBotBinding.userId, ownerScopedIds))
    .returning({ botId: communityBotBinding.userId });
  return rows.length > 0;
}

export type MachineBotSyncRow = {
  id: string;
  name: string;
  discriminator: string;
  description: string;
  ownerName: string;
  ownerDiscriminator: string;
  runtime: string;
  modelName: string | null;
  reasoningEffort: ReasoningEffort | null;
  runtimeConfigRevision: number;
  isActive: boolean;
  seedMemoryMd?: string;
  profileOwnerAuth?: OwnerAuthEnvelope;
};

export const BOT_HAS_PROFILE_OWNER_AUTH_COLUMN = {
  hasProfileOwnerAuth: sql<number>`CASE WHEN ${communityBotBinding.profileOwnerAuth} IS NOT NULL THEN 1 ELSE 0 END`,
} as const;

export const BOT_PROFILE_AUTH_BACKFILL_COLUMNS = {
  ...BOT_HAS_PROFILE_OWNER_AUTH_COLUMN,
  machineMetadata: communityMachine.metadata,
} as const;

export function needsProfileOwnerAuthBackfill(
  machineMetadata: string | null | undefined,
  hasProfileOwnerAuth: number | boolean | null | undefined,
): boolean {
  return !hasProfileOwnerAuth
    && extractMachineOwnerSecurity(machineMetadata)?.ownerSigEnforced === true;
}

export function buildUpdateBotProfileOwnerAuthStatement(
  db: Database,
  ownerScopedIds: SQLWrapper,
  profileOwnerAuth: StoredBotProfileOwnerAuth,
) {
  return db
    .update(communityBotBinding)
    .set({ profileOwnerAuth })
    .where(eq(communityBotBinding.userId, sql`(${ownerScopedIds})`));
}

export async function persistBotProfileOwnerAuthIfMissing(
  db: Database,
  botId: string,
  ownerId: string,
  profileOwnerAuth: OwnerAuthEnvelope,
): Promise<boolean> {
  const ownerScopedIds = selectOwnerScopedBotIds(db, botId, ownerId);
  const rows = await db
    .update(communityBotBinding)
    .set({ profileOwnerAuth })
    .where(and(
      eq(communityBotBinding.userId, sql`(${ownerScopedIds})`),
      isNull(communityBotBinding.profileOwnerAuth),
    ))
    .returning({ botId: communityBotBinding.userId });
  return rows.length > 0;
}

export async function getMachineForOwner(
  db: Database,
  machineId: string,
  ownerId: string,
): Promise<{
  id: string;
  displayName: string;
  status: string;
  availableRuntimes: CommunityMachineRuntime[];
  e2eePubKey?: string;
  hostFingerprint?: string;
  ownerSecurity?: OwnerMachineSecurityMetadata;
} | null> {
  const rows = await db
    .select({
      id: communityMachine.id,
      displayName: communityMachine.displayName,
      status: communityMachine.status,
      availableRuntimes: communityMachine.availableRuntimes,
      metadata: communityMachine.metadata,
      deviceFingerprint: communityMachine.deviceFingerprint,
    })
    .from(communityMachine)
    .where(and(eq(communityMachine.id, machineId), eq(communityMachine.userId, ownerId)))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  const e2eePubKey = extractMachineE2eePubKey(r.metadata);
  const hostFingerprint = extractMachineHostFingerprint(r.metadata, r.deviceFingerprint);
  const ownerSecurity = extractMachineOwnerSecurity(r.metadata);
  return {
    id: r.id,
    displayName: r.displayName,
    status: r.status,
    availableRuntimes: normalizeMachineRuntimes(r.availableRuntimes ?? []),
    ...(e2eePubKey ? { e2eePubKey } : {}),
    ...(hostFingerprint ? { hostFingerprint } : {}),
    ...(ownerSecurity ? { ownerSecurity } : {}),
  };
}

export function normalizeMachineRuntimes(raw: unknown[]): CommunityMachineRuntime[] {
  const normalized: CommunityMachineRuntime[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry.length > 0) normalized.push({ id: entry, status: "healthy" });
    } else if (entry && typeof entry === "object") {
      const parsed = CommunityMachineRuntimeSchema.safeParse(entry);
      if (parsed.success) normalized.push(parsed.data);
    }
  }
  return normalized;
}
