import { and, eq, gte, isNotNull, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import {
  communityMachine,
  communityMachineCredential,
  communityMachineDeviceClaim,
} from "../../community-machine-schema";
import { user } from "../../schema";
import type { Database } from "../..";
import type { CommunityMachineRuntime } from "../../../schemas";
import {
  assertMachineCapacity,
  getMachineCapacitySummary,
  MachineLimitReachedError,
} from "../product-plan";
import { doNameFromHash, hashCredential } from "./machine";

const CREDENTIAL_PREFIX = "cmk_";
const BOOTSTRAP_TOKEN_PREFIX = "cmbp_";
export const AUTO_PAIR_BOOTSTRAP_TTL_MS = 5 * 60_000;
export const AUTO_PAIR_RECOVERY_TTL_MS = 10 * 60_000;

export interface AutoPairCreateOrRecoverInput {
  userId: string;
  operationId: string;
  deviceFingerprint: string;
  recoveryProofHash: string;
  recoveryProof?: string;
  name?: string;
  hostname?: string;
  platform?: string;
  arch?: string;
  osRelease?: string;
  daemonVersion?: string;
  timeZone?: string;
  nowMs?: number;
}

export type AutoPairCreateOrRecoverResult =
  | {
      status: "created" | "recovered";
      machineId: string;
      bootstrapToken: string;
      expiresAt: string;
    }
  | {
      status: "conflict";
      code: "device_already_paired" | "operation_conflict";
      machineId?: string;
    };

export interface AutoPairExchangeInput {
  machineId: string;
  bootstrapToken: string;
  deviceFingerprint: string;
  hostname?: string;
  platform?: string;
  arch?: string;
  osRelease?: string;
  daemonVersion?: string;
  timeZone?: string;
  runtimeReport?: CommunityMachineRuntime[];
  nowMs?: number;
}

export type AutoPairExchangeResult =
  | {
      ok: true;
      machineId: string;
      ownerUserId: string;
      machineKey: string;
      credential: string;
      expiresAt: null;
      sessionOutcome: "committed";
    }
  | {
      ok: false;
      status: 401 | 409;
      code:
        | "invalid_bootstrap_token"
        | "bootstrap_expired"
        | "bootstrap_already_consumed"
        | "machine_already_active";
      error: string;
    };

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isMachineLimitConstraint(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes("MACHINE_LIMIT_REACHED")
    || (error.cause !== error && isMachineLimitConstraint(error.cause))
  );
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    /UNIQUE constraint failed|PRIMARY KEY constraint failed|SQLITE_CONSTRAINT/i.test(error.message)
    || (error.cause !== error && isUniqueConstraintError(error.cause))
  );
}

async function mintBootstrapToken(): Promise<{ token: string; hash: string }> {
  const token = BOOTSTRAP_TOKEN_PREFIX + nanoid(32);
  const hash = await hashCredential(token);
  return { token, hash };
}

async function mintMachineCredential(): Promise<{
  bearer: string;
  hash: string;
  doName: string;
}> {
  const bearer = CREDENTIAL_PREFIX + nanoid(32);
  const hash = await hashCredential(bearer);
  return { bearer, hash, doName: doNameFromHash(hash) };
}

async function findClaimByDevice(db: Database, userId: string, deviceFingerprint: string) {
  const rows = await db
    .select()
    .from(communityMachineDeviceClaim)
    .where(
      and(
        eq(communityMachineDeviceClaim.userId, userId),
        eq(communityMachineDeviceClaim.deviceFingerprint, deviceFingerprint),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function findClaimByOperation(db: Database, userId: string, operationId: string) {
  const rows = await db
    .select()
    .from(communityMachineDeviceClaim)
    .where(
      and(
        eq(communityMachineDeviceClaim.userId, userId),
        isNotNull(communityMachineDeviceClaim.operationId),
        eq(communityMachineDeviceClaim.operationId, operationId),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

async function resolveExistingConflictOrRecover(
  db: Database,
  input: AutoPairCreateOrRecoverInput,
  nowMs: number,
): Promise<AutoPairCreateOrRecoverResult | null> {
  const [deviceClaim, opClaim] = await Promise.all([
    findClaimByDevice(db, input.userId, input.deviceFingerprint),
    findClaimByOperation(db, input.userId, input.operationId),
  ]);

  if (opClaim && opClaim.deviceFingerprint !== input.deviceFingerprint) {
    return {
      status: "conflict",
      code: "operation_conflict",
      machineId: opClaim.machineId,
    };
  }

  if (!deviceClaim) {
    // Safety net for any legacy machine row inserted without a claim during rolling cutover.
    const legacyRows = await db
      .select({
        id: communityMachine.id,
        status: communityMachine.status,
        updatedAt: communityMachine.updatedAt,
      })
      .from(communityMachine)
      .where(
        and(
          eq(communityMachine.userId, input.userId),
          eq(communityMachine.deviceFingerprint, input.deviceFingerprint),
        ),
      )
      .limit(10);
    legacyRows.sort((a, b) => {
      const statusRank = (a.status === "online" ? 0 : 1) - (b.status === "online" ? 0 : 1);
      if (statusRank !== 0) return statusRank;
      if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
      return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
    });
    const legacy = legacyRows[0];
    if (!legacy) return null;
    try {
      await db
        .insert(communityMachineDeviceClaim)
        .values({
          userId: input.userId,
          deviceFingerprint: input.deviceFingerprint,
          machineId: legacy.id,
          operationId: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        })
        .onConflictDoNothing();
    } catch {
      // Best-effort backfill; still refuse duplicate creation.
    }
    return {
      status: "conflict",
      code: "device_already_paired",
      machineId: legacy.id,
    };
  }

  // Enforce all 7 locked conditions for one-shot unclaimed recovery.
  const canAttemptRecovery =
    deviceClaim.operationId !== null
    && deviceClaim.operationId === input.operationId
    && deviceClaim.recoveredAt === null
    && deviceClaim.bootstrapConsumedAt === null
    && deviceClaim.recoveryExpiresAt !== null
    && nowMs <= deviceClaim.recoveryExpiresAt
    && typeof input.recoveryProof === "string"
    && deviceClaim.recoveryProofHash !== null;

  if (!canAttemptRecovery) {
    return {
      status: "conflict",
      code: "device_already_paired",
      machineId: deviceClaim.machineId,
    };
  }

  const providedProofHash = await hashCredential(input.recoveryProof!);
  if (!constantTimeEqualHex(providedProofHash, deviceClaim.recoveryProofHash!)) {
    return {
      status: "conflict",
      code: "device_already_paired",
      machineId: deviceClaim.machineId,
    };
  }

  const [machineRows, credRows] = await Promise.all([
    db
      .select({
        id: communityMachine.id,
        status: communityMachine.status,
        lastSeenAt: communityMachine.lastSeenAt,
      })
      .from(communityMachine)
      .where(
        and(
          eq(communityMachine.id, deviceClaim.machineId),
          eq(communityMachine.userId, input.userId),
        ),
      )
      .limit(1),
    db
      .select({
        id: communityMachineCredential.id,
        lastUsedAt: communityMachineCredential.lastUsedAt,
        revokedAt: communityMachineCredential.revokedAt,
      })
      .from(communityMachineCredential)
      .where(eq(communityMachineCredential.machineId, deviceClaim.machineId))
      .limit(1),
  ]);

  const machine = machineRows[0];
  if (
    !machine
    || machine.status !== "offline"
    || machine.lastSeenAt !== null
    || credRows.length > 0
  ) {
    return {
      status: "conflict",
      code: "device_already_paired",
      machineId: deviceClaim.machineId,
    };
  }

  const freshBootstrap = await mintBootstrapToken();
  const bootstrapExpiresAt = nowMs + AUTO_PAIR_BOOTSTRAP_TTL_MS;
  const updated = await db
    .update(communityMachineDeviceClaim)
    .set({
      bootstrapTokenHash: freshBootstrap.hash,
      bootstrapExpiresAt,
      recoveredAt: nowMs,
      updatedAt: nowMs,
    })
    .where(
      and(
        eq(communityMachineDeviceClaim.userId, input.userId),
        eq(communityMachineDeviceClaim.deviceFingerprint, input.deviceFingerprint),
        eq(communityMachineDeviceClaim.operationId, input.operationId),
        isNull(communityMachineDeviceClaim.recoveredAt),
        isNull(communityMachineDeviceClaim.bootstrapConsumedAt),
        gte(communityMachineDeviceClaim.recoveryExpiresAt, nowMs),
      ),
    )
    .returning({ machineId: communityMachineDeviceClaim.machineId });

  if (updated.length !== 1) {
    return {
      status: "conflict",
      code: "device_already_paired",
      machineId: deviceClaim.machineId,
    };
  }

  return {
    status: "recovered",
    machineId: deviceClaim.machineId,
    bootstrapToken: freshBootstrap.token,
    expiresAt: new Date(bootstrapExpiresAt).toISOString(),
  };
}

export async function createOrRecoverAutoPairClaim(
  db: Database,
  input: AutoPairCreateOrRecoverInput,
): Promise<AutoPairCreateOrRecoverResult> {
  const nowMs = input.nowMs ?? Date.now();
  const existing = await resolveExistingConflictOrRecover(db, input, nowMs);
  if (existing) return existing;

  await assertMachineCapacity(db, input.userId, "owned");

  const machineId = "cm_" + nanoid();
  const bootstrap = await mintBootstrapToken();
  const nowIso = new Date(nowMs).toISOString();
  const recoveryExpiresAt = nowMs + AUTO_PAIR_RECOVERY_TTL_MS;
  const bootstrapExpiresAt = nowMs + AUTO_PAIR_BOOTSTRAP_TTL_MS;
  const resolvedHostname = input.hostname ?? input.name ?? "";
  const resolvedDisplayName = input.name ?? input.hostname ?? "";

  const insertMachine = db.insert(communityMachine).values({
    id: machineId,
    userId: input.userId,
    displayName: resolvedDisplayName,
    hostname: resolvedHostname,
    platform: input.platform ?? "",
    arch: input.arch ?? "",
    osRelease: input.osRelease ?? "",
    daemonVersion: input.daemonVersion ?? "",
    timeZone: input.timeZone ?? null,
    deviceFingerprint: input.deviceFingerprint,
    metadata: null,
    availableRuntimes: [],
    status: "offline",
    lastSeenAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const insertClaim = db.insert(communityMachineDeviceClaim).values({
    userId: input.userId,
    deviceFingerprint: input.deviceFingerprint,
    machineId,
    operationId: input.operationId,
    recoveryProofHash: input.recoveryProofHash,
    recoveryExpiresAt,
    recoveredAt: null,
    bootstrapTokenHash: bootstrap.hash,
    bootstrapExpiresAt,
    bootstrapConsumedAt: null,
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  try {
    await db.batch([insertMachine, insertClaim]);
  } catch (error) {
    if (isMachineLimitConstraint(error)) {
      throw new MachineLimitReachedError(await getMachineCapacitySummary(db, input.userId));
    }
    if (isUniqueConstraintError(error)) {
      const raced = await resolveExistingConflictOrRecover(db, input, nowMs);
      if (raced) return raced;
      return {
        status: "conflict",
        code: "device_already_paired",
      };
    }
    throw error;
  }

  return {
    status: "created",
    machineId,
    bootstrapToken: bootstrap.token,
    expiresAt: new Date(bootstrapExpiresAt).toISOString(),
  };
}

export async function exchangeAutoPairBootstrapToken(
  db: Database,
  input: AutoPairExchangeInput,
): Promise<AutoPairExchangeResult> {
  const nowMs = input.nowMs ?? Date.now();
  const tokenHash = await hashCredential(input.bootstrapToken);

  const claimRows = await db
    .select({
      userId: communityMachineDeviceClaim.userId,
      deviceFingerprint: communityMachineDeviceClaim.deviceFingerprint,
      machineId: communityMachineDeviceClaim.machineId,
      bootstrapTokenHash: communityMachineDeviceClaim.bootstrapTokenHash,
      bootstrapExpiresAt: communityMachineDeviceClaim.bootstrapExpiresAt,
      bootstrapConsumedAt: communityMachineDeviceClaim.bootstrapConsumedAt,
      ownerIsBot: user.isBot,
      ownerDeletedAt: user.deletedAt,
    })
    .from(communityMachineDeviceClaim)
    .innerJoin(user, eq(communityMachineDeviceClaim.userId, user.id))
    .where(
      and(
        isNotNull(communityMachineDeviceClaim.bootstrapTokenHash),
        eq(communityMachineDeviceClaim.bootstrapTokenHash, tokenHash),
        isNull(user.deletedAt),
        eq(user.isBot, false),
      ),
    )
    .limit(1);
  const claim = claimRows[0];
  if (
    !claim
    || claim.ownerIsBot
    || claim.ownerDeletedAt !== null
    || claim.machineId !== input.machineId
    || claim.deviceFingerprint !== input.deviceFingerprint
  ) {
    return {
      ok: false,
      status: 401,
      code: "invalid_bootstrap_token",
      error: "Invalid bootstrap token",
    };
  }

  if (claim.bootstrapConsumedAt !== null) {
    return {
      ok: false,
      status: 409,
      code: "bootstrap_already_consumed",
      error: "Bootstrap token has already been used",
    };
  }

  if (claim.bootstrapExpiresAt === null || nowMs > claim.bootstrapExpiresAt) {
    return {
      ok: false,
      status: 401,
      code: "bootstrap_expired",
      error: "Bootstrap token has expired",
    };
  }

  const [machineRows, credRows] = await Promise.all([
    db
      .select()
      .from(communityMachine)
      .where(
        and(
          eq(communityMachine.id, claim.machineId),
          eq(communityMachine.userId, claim.userId),
        ),
      )
      .limit(1),
    db
      .select({ id: communityMachineCredential.id })
      .from(communityMachineCredential)
      .where(eq(communityMachineCredential.machineId, claim.machineId))
      .limit(1),
  ]);

  const machine = machineRows[0];
  if (!machine) {
    return {
      ok: false,
      status: 401,
      code: "invalid_bootstrap_token",
      error: "Invalid bootstrap token",
    };
  }

  if (machine.status !== "offline" || machine.lastSeenAt !== null || credRows.length > 0) {
    return {
      ok: false,
      status: 409,
      code: "machine_already_active",
      error: "Machine has already been activated",
    };
  }

  const credential = await mintMachineCredential();

  // Re-verify active non-bot human owner atomically during single-use token
  // consumption so a concurrent soft-delete between lookup and consume fails
  // closed with 0 minted credentials and 0 machine mutations.
  const activeHumanUserId = sql`(SELECT ${user.id} FROM ${user} WHERE ${user.id} = ${claim.userId} AND ${user.isBot} = 0 AND ${user.deletedAt} IS NULL LIMIT 1)`;

  // Atomically consume the single-use bootstrap token before writing the credential.
  const consumed = await db
    .update(communityMachineDeviceClaim)
    .set({
      bootstrapConsumedAt: nowMs,
      updatedAt: nowMs,
    })
    .where(
      and(
        eq(communityMachineDeviceClaim.userId, claim.userId),
        eq(communityMachineDeviceClaim.userId, activeHumanUserId),
        eq(communityMachineDeviceClaim.deviceFingerprint, claim.deviceFingerprint),
        eq(communityMachineDeviceClaim.machineId, claim.machineId),
        eq(communityMachineDeviceClaim.bootstrapTokenHash, tokenHash),
        isNull(communityMachineDeviceClaim.bootstrapConsumedAt),
        gte(communityMachineDeviceClaim.bootstrapExpiresAt, nowMs),
      ),
    )
    .returning({ machineId: communityMachineDeviceClaim.machineId });

  if (consumed.length !== 1) {
    const ownerRows = await db
      .select({ isBot: user.isBot, deletedAt: user.deletedAt })
      .from(user)
      .where(eq(user.id, claim.userId))
      .limit(1);
    const owner = ownerRows[0];
    if (!owner || owner.isBot || owner.deletedAt !== null) {
      return {
        ok: false,
        status: 401,
        code: "invalid_bootstrap_token",
        error: "Invalid bootstrap token",
      };
    }
    return {
      ok: false,
      status: 409,
      code: "bootstrap_already_consumed",
      error: "Bootstrap token has already been used or expired",
    };
  }

  const nowIso = new Date(nowMs).toISOString();
  const nextHostname = input.hostname ?? machine.hostname;
  const nextDisplayName = machine.displayName || nextHostname;

  const updateMachine = db
    .update(communityMachine)
    .set({
      hostname: nextHostname,
      displayName: nextDisplayName,
      platform: input.platform ?? machine.platform,
      arch: input.arch ?? machine.arch,
      osRelease: input.osRelease ?? machine.osRelease,
      daemonVersion: input.daemonVersion ?? machine.daemonVersion,
      timeZone: input.timeZone ?? machine.timeZone,
      availableRuntimes: input.runtimeReport ?? machine.availableRuntimes,
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(communityMachine.id, claim.machineId),
        eq(communityMachine.userId, claim.userId),
      ),
    );

  const insertCredential = db.insert(communityMachineCredential).values({
    userId: claim.userId,
    machineId: claim.machineId,
    credentialHash: credential.hash,
    doName: credential.doName,
    createdAt: nowIso,
  });

  // Once dispatched, never reopen the single-use bootstrap token on ambiguous failure.
  await db.batch([updateMachine, insertCredential]);

  return {
    ok: true,
    machineId: claim.machineId,
    ownerUserId: claim.userId,
    machineKey: credential.bearer,
    credential: credential.bearer,
    expiresAt: null,
    sessionOutcome: "committed",
  };
}
