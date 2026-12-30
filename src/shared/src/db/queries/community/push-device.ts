import { and, desc, eq, gte, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { communityPushDevice } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";

export type PushDevicePlatform = "ios" | "android";
export type PushProviderEnvironment = "sandbox" | "production";

export const PUSH_CAPABILITY_RICH_IOS = 1 << 0;
export const PUSH_CAPABILITY_DIRECT_REPLY_ANDROID = 1 << 1;
export const PUSH_CAPABILITY_LIVE_ACTIVITY_IOS = 1 << 2;
export const PUSH_CAPABILITY_LIVE_UPDATES_ANDROID = 1 << 3;
export const PUSH_CAPABILITY_ALL_MASK =
  PUSH_CAPABILITY_RICH_IOS
  | PUSH_CAPABILITY_DIRECT_REPLY_ANDROID
  | PUSH_CAPABILITY_LIVE_ACTIVITY_IOS
  | PUSH_CAPABILITY_LIVE_UPDATES_ANDROID;

export type PushDeviceCapabilityFlag =
  | "rich_ios"
  | "direct_reply_android"
  | "live_activity_ios"
  | "live_updates_android";

const CAPABILITY_FLAG_BITS: ReadonlyArray<readonly [PushDeviceCapabilityFlag, number]> = [
  ["rich_ios", PUSH_CAPABILITY_RICH_IOS],
  ["direct_reply_android", PUSH_CAPABILITY_DIRECT_REPLY_ANDROID],
  ["live_activity_ios", PUSH_CAPABILITY_LIVE_ACTIVITY_IOS],
  ["live_updates_android", PUSH_CAPABILITY_LIVE_UPDATES_ANDROID],
];

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const DIRECT_REPLY_TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1000;

export function normalizePushDeviceCapabilityMask(value: number | null | undefined): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return 0;
  return value & PUSH_CAPABILITY_ALL_MASK;
}

export function encodePushDeviceCapabilities(
  flags: readonly PushDeviceCapabilityFlag[] | null | undefined,
): number {
  if (!flags || flags.length === 0) return 0;
  let mask = 0;
  for (const [flag, bit] of CAPABILITY_FLAG_BITS) {
    if (flags.includes(flag)) mask |= bit;
  }
  return mask;
}

export function decodePushDeviceCapabilities(
  mask: number | null | undefined,
): PushDeviceCapabilityFlag[] {
  const normalized = normalizePushDeviceCapabilityMask(mask);
  const out: PushDeviceCapabilityFlag[] = [];
  for (const [flag, bit] of CAPABILITY_FLAG_BITS) {
    if ((normalized & bit) !== 0) out.push(flag);
  }
  return out;
}

export function hasPushDeviceCapability(
  mask: number | null | undefined,
  bit: number,
): boolean {
  return (normalizePushDeviceCapabilityMask(mask) & bit) !== 0;
}

export interface PushDeviceMetadata {
  installationId: string;
  platform: PushDevicePlatform;
  providerEnvironment: PushProviderEnvironment;
  appVersion: string | null;
  capabilities?: number;
  lastSeenAt: string;
  disabledAt: string | null;
}

export interface ActivePushDevice {
  id: string;
  installationId: string;
  platform: PushDevicePlatform;
  providerEnvironment: PushProviderEnvironment;
  providerTokenEncrypted: string;
  capabilities?: number;
  liveActivityStartTokenEncrypted?: string | null;
  liveActivityPushTokenEncrypted?: string | null;
  liveActivityUpdatedAt?: string | null;
}

export interface RegisterPushDeviceInput {
  userId: string;
  installationId: string;
  platform: PushDevicePlatform;
  providerEnvironment: PushProviderEnvironment;
  providerTokenEncrypted: string;
  providerTokenHash: string;
  previousProviderTokenHash?: string;
  appVersion?: string;
  capabilities?: number;
  now: string;
}

export type RegisterPushDeviceResult =
  | { ok: true; device: PushDeviceMetadata }
  | { ok: false; reason: "ownership-conflict" };

const MAX_ACTIVE_PUSH_DEVICES_PER_USER = 16;

const CLEARED_AUX_TOKENS = {
  liveActivityStartTokenEncrypted: null,
  liveActivityPushTokenEncrypted: null,
  liveActivityUpdatedAt: null,
  directReplyTokenHash: null,
  directReplyTokenIssuedAt: null,
} as const;

const metadataProjection = {
  installationId: communityPushDevice.installationId,
  platform: communityPushDevice.platform,
  providerEnvironment: communityPushDevice.providerEnvironment,
  appVersion: communityPushDevice.appVersion,
  capabilities: communityPushDevice.capabilities,
  lastSeenAt: communityPushDevice.lastSeenAt,
  disabledAt: communityPushDevice.disabledAt,
};

export async function registerPushDevice(
  db: Database,
  input: RegisterPushDeviceInput,
): Promise<RegisterPushDeviceResult> {
  const capabilities = normalizePushDeviceCapabilityMask(input.capabilities);
  const ownershipProof = or(
    eq(communityPushDevice.userId, input.userId),
    eq(communityPushDevice.providerTokenHash, input.providerTokenHash),
    input.previousProviderTokenHash
      ? eq(
          communityPushDevice.providerTokenHash,
          input.previousProviderTokenHash,
        )
      : undefined,
  );

  // Preserve Live Activity & Direct Reply tokens across same-owner refreshes,
  // but wipe them atomically if ownership transfers to a different user.
  const preserveForSameOwner = (column: unknown) =>
    sql<string | null>`CASE WHEN ${communityPushDevice.userId} = ${input.userId} THEN ${column} ELSE NULL END`;
  const sameOwnerStartToken = preserveForSameOwner(communityPushDevice.liveActivityStartTokenEncrypted);
  const sameOwnerPushToken = preserveForSameOwner(communityPushDevice.liveActivityPushTokenEncrypted);
  const sameOwnerLiveAt = preserveForSameOwner(communityPushDevice.liveActivityUpdatedAt);
  const sameOwnerReplyHash = preserveForSameOwner(communityPushDevice.directReplyTokenHash);
  const sameOwnerReplyAt = preserveForSameOwner(communityPushDevice.directReplyTokenIssuedAt);

  const rows = await db
    .insert(communityPushDevice)
    .values({
      userId: input.userId,
      installationId: input.installationId,
      platform: input.platform,
      providerEnvironment: input.providerEnvironment,
      providerTokenEncrypted: input.providerTokenEncrypted,
      providerTokenHash: input.providerTokenHash,
      appVersion: input.appVersion ?? null,
      capabilities,
      lastSeenAt: input.now,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: communityPushDevice.installationId,
      set: {
        userId: input.userId,
        platform: input.platform,
        providerEnvironment: input.providerEnvironment,
        providerTokenEncrypted: input.providerTokenEncrypted,
        providerTokenHash: input.providerTokenHash,
        appVersion: input.appVersion ?? null,
        capabilities,
        liveActivityStartTokenEncrypted: sameOwnerStartToken,
        liveActivityPushTokenEncrypted: sameOwnerPushToken,
        liveActivityUpdatedAt: sameOwnerLiveAt,
        directReplyTokenHash: sameOwnerReplyHash,
        directReplyTokenIssuedAt: sameOwnerReplyAt,
        lastSeenAt: input.now,
        disabledAt: null,
        updatedAt: input.now,
      },
      setWhere: ownershipProof,
    })
    .returning(metadataProjection);

  const device = rows[0];
  if (!device) return { ok: false, reason: "ownership-conflict" };

  await db
    .update(communityPushDevice)
    .set({ ...CLEARED_AUX_TOKENS, disabledAt: input.now, updatedAt: input.now })
    .where(
      and(
        eq(communityPushDevice.providerTokenHash, input.providerTokenHash),
        eq(communityPushDevice.userId, input.userId),
        isNull(communityPushDevice.disabledAt),
        ne(communityPushDevice.installationId, input.installationId),
      ),
    );

  const activeRows = await db
    .select({
      id: communityPushDevice.id,
      installationId: communityPushDevice.installationId,
    })
    .from(communityPushDevice)
    .where(
      and(
        eq(communityPushDevice.userId, input.userId),
        isNull(communityPushDevice.disabledAt),
      ),
    )
    .orderBy(
      desc(communityPushDevice.lastSeenAt),
      desc(communityPushDevice.updatedAt),
      desc(communityPushDevice.id),
    );

  if (activeRows.length > MAX_ACTIVE_PUSH_DEVICES_PER_USER) {
    const keepCount = activeRows.some((row) => row.installationId === input.installationId)
      ? MAX_ACTIVE_PUSH_DEVICES_PER_USER - 1
      : MAX_ACTIVE_PUSH_DEVICES_PER_USER;
    const overflowIds = activeRows
      .filter((row) => row.installationId !== input.installationId)
      .slice(keepCount)
      .map((row) => row.id);
    if (overflowIds.length > 0) {
      await runBatchDynamic(
        db,
        overflowIds.map((id) =>
          db
            .update(communityPushDevice)
            .set({ ...CLEARED_AUX_TOKENS, disabledAt: input.now, updatedAt: input.now })
            .where(
              and(
                eq(communityPushDevice.id, id),
                sql`+${communityPushDevice.userId} = ${input.userId}`,
                isNull(communityPushDevice.disabledAt),
              ),
            ),
        ),
      );
    }
  }

  return {
    ok: true,
    device: {
      ...device,
      capabilities: normalizePushDeviceCapabilityMask(device.capabilities),
      platform: device.platform as PushDevicePlatform,
      providerEnvironment:
        device.providerEnvironment as PushProviderEnvironment,
    },
  };
}

export interface DisablePushDeviceInput {
  userId: string;
  installationId: string;
  providerTokenHash?: string;
  previousProviderTokenHash?: string;
  now: string;
}

export async function disablePushDevice(
  db: Database,
  input: DisablePushDeviceInput,
): Promise<boolean> {
  const ownershipProof = or(
    eq(communityPushDevice.userId, input.userId),
    input.providerTokenHash
      ? eq(communityPushDevice.providerTokenHash, input.providerTokenHash)
      : undefined,
    input.previousProviderTokenHash
      ? eq(
          communityPushDevice.providerTokenHash,
          input.previousProviderTokenHash,
        )
      : undefined,
  );

  const rows = await db
    .update(communityPushDevice)
    .set({ ...CLEARED_AUX_TOKENS, disabledAt: input.now, updatedAt: input.now })
    .where(
      and(
        eq(communityPushDevice.installationId, input.installationId),
        isNull(communityPushDevice.disabledAt),
        ownershipProof,
      ),
    )
    .returning({ id: communityPushDevice.id });

  return rows.length > 0;
}

export interface UpdatePushDeviceLiveActivityTokensInput {
  userId: string;
  installationId: string;
  startTokenEncrypted?: string | null;
  pushTokenEncrypted?: string | null;
  now: string;
}

export async function updatePushDeviceLiveActivityTokens(
  db: Database,
  input: UpdatePushDeviceLiveActivityTokensInput,
): Promise<boolean> {
  if (input.startTokenEncrypted === undefined && input.pushTokenEncrypted === undefined) {
    return false;
  }
  const rows = await db
    .update(communityPushDevice)
    .set({
      ...(input.startTokenEncrypted !== undefined
        ? { liveActivityStartTokenEncrypted: input.startTokenEncrypted }
        : {}),
      ...(input.pushTokenEncrypted !== undefined
        ? { liveActivityPushTokenEncrypted: input.pushTokenEncrypted }
        : {}),
      liveActivityUpdatedAt: input.now,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(communityPushDevice.installationId, input.installationId),
        eq(communityPushDevice.userId, input.userId),
        isNull(communityPushDevice.disabledAt),
      ),
    )
    .returning({ id: communityPushDevice.id });
  return rows.length > 0;
}

export async function clearPushDeviceLiveActivityPushToken(
  db: Database,
  input: { userId: string; installationId: string; now: string },
): Promise<boolean> {
  const rows = await db
    .update(communityPushDevice)
    .set({
      liveActivityPushTokenEncrypted: null,
      liveActivityUpdatedAt: input.now,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(communityPushDevice.installationId, input.installationId),
        eq(communityPushDevice.userId, input.userId),
        isNull(communityPushDevice.disabledAt),
      ),
    )
    .returning({ id: communityPushDevice.id });
  return rows.length > 0;
}

export async function setPushDeviceDirectReplyTokenHash(
  db: Database,
  input: { userId: string; installationId: string; tokenHash: string; now: string },
): Promise<boolean> {
  if (!SHA256_HEX_RE.test(input.tokenHash)) return false;
  const rows = await db
    .update(communityPushDevice)
    .set({
      directReplyTokenHash: input.tokenHash,
      directReplyTokenIssuedAt: input.now,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(communityPushDevice.installationId, input.installationId),
        eq(communityPushDevice.userId, input.userId),
        isNull(communityPushDevice.disabledAt),
      ),
    )
    .returning({ id: communityPushDevice.id });
  return rows.length > 0;
}

export async function clearPushDeviceDirectReplyTokenHash(
  db: Database,
  input: { userId: string; installationId: string; now: string },
): Promise<boolean> {
  const rows = await db
    .update(communityPushDevice)
    .set({
      directReplyTokenHash: null,
      directReplyTokenIssuedAt: null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(communityPushDevice.installationId, input.installationId),
        eq(communityPushDevice.userId, input.userId),
      ),
    )
    .returning({ id: communityPushDevice.id });
  return rows.length > 0;
}

export async function clearUserDirectReplyTokenHashes(
  db: Database,
  input: { userId: string; excludeInstallationId?: string; now: string },
): Promise<number> {
  const rows = await db
    .update(communityPushDevice)
    .set({
      directReplyTokenHash: null,
      directReplyTokenIssuedAt: null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(communityPushDevice.userId, input.userId),
        isNull(communityPushDevice.disabledAt),
        isNotNull(communityPushDevice.directReplyTokenHash),
        ...(input.excludeInstallationId
          ? [ne(communityPushDevice.installationId, input.excludeInstallationId)]
          : []),
      ),
    )
    .returning({ id: communityPushDevice.id });
  return rows.length;
}

export interface AuthenticatedDirectReplyDevice {
  userId: string;
  installationId: string;
  platform: PushDevicePlatform;
}

export async function authenticateDirectReplyDevice(
  db: Database,
  input: { installationId: string; tokenHash: string; now?: string },
): Promise<AuthenticatedDirectReplyDevice | null> {
  if (!input.installationId || !SHA256_HEX_RE.test(input.tokenHash)) return null;
  const nowMs = input.now !== undefined ? Date.parse(input.now) : Date.now();
  if (!Number.isFinite(nowMs)) return null;
  const minIssuedAt = new Date(nowMs - DIRECT_REPLY_TOKEN_TTL_MS).toISOString();
  const rows = await db
    .select({
      userId: communityPushDevice.userId,
      installationId: communityPushDevice.installationId,
      platform: communityPushDevice.platform,
    })
    .from(communityPushDevice)
    .innerJoin(user, eq(user.id, communityPushDevice.userId))
    .where(
      and(
        eq(communityPushDevice.installationId, input.installationId),
        eq(communityPushDevice.directReplyTokenHash, input.tokenHash),
        isNotNull(communityPushDevice.directReplyTokenIssuedAt),
        gte(communityPushDevice.directReplyTokenIssuedAt, minIssuedAt),
        isNull(communityPushDevice.disabledAt),
        eq(user.isBot, false),
        isNull(user.deletedAt),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    userId: row.userId,
    installationId: row.installationId,
    platform: row.platform as PushDevicePlatform,
  };
}

export async function listActivePushDevices(
  db: Database,
  userId: string,
): Promise<ActivePushDevice[]> {
  return (await listActivePushDevicesForUsers(db, [userId])).get(userId) ?? [];
}

export async function listActivePushDevicesForUsers(
  db: Database,
  userIds: readonly string[],
): Promise<Map<string, ActivePushDevice[]>> {
  const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))];
  const byUser = new Map<string, ActivePushDevice[]>();
  if (uniqueIds.length === 0) return byUser;

  const rows = await db
    .select({
      userId: communityPushDevice.userId,
      id: communityPushDevice.id,
      installationId: communityPushDevice.installationId,
      platform: communityPushDevice.platform,
      providerEnvironment: communityPushDevice.providerEnvironment,
      providerTokenEncrypted: communityPushDevice.providerTokenEncrypted,
      capabilities: communityPushDevice.capabilities,
      liveActivityStartTokenEncrypted: communityPushDevice.liveActivityStartTokenEncrypted,
      liveActivityPushTokenEncrypted: communityPushDevice.liveActivityPushTokenEncrypted,
      liveActivityUpdatedAt: communityPushDevice.liveActivityUpdatedAt,
      createdAt: communityPushDevice.createdAt,
    })
    .from(communityPushDevice)
    .where(
      and(
        inArray(communityPushDevice.userId, jsonTextSet(db, uniqueIds)),
        isNull(communityPushDevice.disabledAt),
      ),
    );
  rows.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  for (const row of rows) {
    const device: ActivePushDevice = {
      id: row.id,
      installationId: row.installationId,
      platform: row.platform as PushDevicePlatform,
      providerEnvironment: row.providerEnvironment as PushProviderEnvironment,
      providerTokenEncrypted: row.providerTokenEncrypted,
      capabilities: normalizePushDeviceCapabilityMask(row.capabilities),
      liveActivityStartTokenEncrypted: row.liveActivityStartTokenEncrypted ?? null,
      liveActivityPushTokenEncrypted: row.liveActivityPushTokenEncrypted ?? null,
      liveActivityUpdatedAt: row.liveActivityUpdatedAt ?? null,
    };
    const existing = byUser.get(row.userId);
    if (existing) {
      existing.push(device);
    } else {
      byUser.set(row.userId, [device]);
    }
  }
  return byUser;
}

export interface ActivePushTarget {
  userId: string;
  installationId: string;
}

export function buildActivePushTargetsQuery(db: Database, uniqueIds: readonly string[]) {
  const idSet = jsonTextSet(db, uniqueIds).as("push_target_ids");
  return db
    .select({
      id: communityPushDevice.id,
      userId: communityPushDevice.userId,
      installationId: communityPushDevice.installationId,
      createdAt: communityPushDevice.createdAt,
      isBot: user.isBot,
      deletedAt: user.deletedAt,
    })
    .from(idSet)
    .crossJoin(communityPushDevice)
    .crossJoin(user)
    .where(
      and(
        eq(communityPushDevice.userId, idSet.value),
        isNull(communityPushDevice.disabledAt),
        eq(user.id, communityPushDevice.userId),
      ),
    );
}

export function mapActivePushTargetRows(
  rows: Awaited<ReturnType<typeof buildActivePushTargetsQuery>>,
): ActivePushTarget[] {
  return rows
    .filter((row) => !row.isBot && row.deletedAt === null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .map((row) => ({ userId: row.userId, installationId: row.installationId }));
}

export async function listActivePushTargetsForUsers(
  db: Database,
  userIds: readonly string[],
): Promise<ActivePushTarget[]> {
  const uniqueIds = [...new Set(userIds.filter((id) => id.length > 0))];
  if (uniqueIds.length === 0) return [];
  return mapActivePushTargetRows(await buildActivePushTargetsQuery(db, uniqueIds));
}
