import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { communityPushDevice } from "../../community-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";

export type PushDevicePlatform = "ios" | "android";
export type PushProviderEnvironment = "sandbox" | "production";

export interface PushDeviceMetadata {
  installationId: string;
  platform: PushDevicePlatform;
  providerEnvironment: PushProviderEnvironment;
  appVersion: string | null;
  lastSeenAt: string;
  disabledAt: string | null;
}

export interface ActivePushDevice {
  id: string;
  installationId: string;
  platform: PushDevicePlatform;
  providerEnvironment: PushProviderEnvironment;
  providerTokenEncrypted: string;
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
  now: string;
}

export type RegisterPushDeviceResult =
  | { ok: true; device: PushDeviceMetadata }
  | { ok: false; reason: "ownership-conflict" };

const MAX_ACTIVE_PUSH_DEVICES_PER_USER = 16;

const metadataProjection = {
  installationId: communityPushDevice.installationId,
  platform: communityPushDevice.platform,
  providerEnvironment: communityPushDevice.providerEnvironment,
  appVersion: communityPushDevice.appVersion,
  lastSeenAt: communityPushDevice.lastSeenAt,
  disabledAt: communityPushDevice.disabledAt,
};

export async function registerPushDevice(
  db: Database,
  input: RegisterPushDeviceInput,
): Promise<RegisterPushDeviceResult> {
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
    .set({ disabledAt: input.now, updatedAt: input.now })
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
            .set({ disabledAt: input.now, updatedAt: input.now })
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
    .set({ disabledAt: input.now, updatedAt: input.now })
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
