import { and, asc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import {
  communityAgentRunnerKey,
  communityBotBinding,
  communityMachine,
  communityMachineCredential,
  communityMachineToken,
} from "../../community-machine-schema";
import type { Database } from "../..";
import { mergeMachineMetadata } from "../../../contracts/remote-clones-contract";
import { DeviceFingerprintSchema } from "../../../schemas";
import {
  doNameFromHash,
  hashCredential,
  type MachineMetadataInput,
  type MachineRow,
} from "./machine";
import { recordRuntimeConnectedStatement } from "./funnel-analytics";

import { assertMachineCapacity, getMachineCapacitySummary, MachineLimitReachedError, machinesMaxForUserSql } from "../product-plan";

const CREDENTIAL_PREFIX = "cmk_";
export const MACHINE_READY_LAST_SEEN_THROTTLE_MS = 300_000;

function normalizeDeviceFingerprint(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  return DeviceFingerprintSchema.safeParse(value).success ? value : undefined;
}

async function findMachineForDeviceFingerprint(
  db: Database,
  userId: string,
  deviceFingerprint: string,
): Promise<{ id: string; status: string } | null> {
  const hasBoundBot = exists(
    db
      .select({ one: sql`1` })
      .from(communityBotBinding)
      .where(eq(communityBotBinding.machineId, communityMachine.id)),
  );
  const rows = await db
    .select({
      id: communityMachine.id,
      status: communityMachine.status,
    })
    .from(communityMachine)
    .where(
      and(
        eq(communityMachine.userId, userId),
        eq(communityMachine.deviceFingerprint, deviceFingerprint),
      ),
    )
    .orderBy(
      sql`CASE WHEN ${hasBoundBot} THEN 0 ELSE 1 END ASC`,
      asc(communityMachine.createdAt),
      asc(communityMachine.id),
    )
    .limit(1);
  return rows[0] ?? null;
}

export type MachineSessionEpochCommand =
  | {
      type: "rotate";
      tokenId: string;
      expectedMachineId?: string;
      metadata: MachineMetadataInput;
    }
  | {
      type: "ready";
      epoch: MachineSessionEpoch;
      metadata: MachineMetadataInput;
    }
  | { type: "renew"; epoch: MachineSessionEpoch }
  | { type: "close"; epoch: MachineSessionEpoch }
  | { type: "expire"; epoch: MachineSessionEpoch };

export interface MachineSessionEpoch {
  userId: string;
  machineId: string;
  credentialHash: string;
}

export type MachineSessionEpochResult =
  | {
      type: "rotated";
      credential: string;
      machineId: string;
      userId: string;
      revokedDoNames: string[];
    }
  | {
      type: "transitioned";
      machine: MachineRow;
      priorLastSeenAt: string | null;
      priorAvailableRuntimes: MachineRow["availableRuntimes"];
      priorDaemonVersion: string;
      priorMetadata?: string | null;
      priorStatus: "online" | "offline";
    }
  | { type: "stale_epoch" };

/**
 * The sole state-transition boundary for a daemon's server-side session.
 * Rotation replaces the credential epoch atomically; every live-lease write
 * is fenced by that epoch, so delayed work from a revoked DO is a no-op.
 */
export function transitionMachineSessionEpoch(
  db: Database,
  command: Extract<MachineSessionEpochCommand, { type: "rotate" }>,
): Promise<Extract<MachineSessionEpochResult, { type: "rotated" }>>;
export function transitionMachineSessionEpoch(
  db: Database,
  command: Exclude<MachineSessionEpochCommand, { type: "rotate" }>,
): Promise<Exclude<MachineSessionEpochResult, { type: "rotated" }>>;
export async function transitionMachineSessionEpoch(
  db: Database,
  command: MachineSessionEpochCommand,
): Promise<MachineSessionEpochResult> {
  if (command.type === "rotate") return rotateMachineSessionEpoch(db, command);
  return transitionLiveLease(db, command);
}

async function transitionLiveLease(
  db: Database,
  command: Exclude<MachineSessionEpochCommand, { type: "rotate" }>,
): Promise<MachineSessionEpochResult> {
  const { epoch } = command;
  const nowIso = new Date().toISOString();
  const currentEpochMachineIds = db
    .select({ machineId: communityMachineCredential.machineId })
    .from(communityMachineCredential)
    .where(
      and(
        eq(communityMachineCredential.credentialHash, epoch.credentialHash),
        isNull(communityMachineCredential.revokedAt),
      ),
    );
  const currentEpochGuard = inArray(communityMachine.id, currentEpochMachineIds);

  if (command.type === "renew") {
    const fastRows = await db
      .update(communityMachine)
      .set({ lastSeenAt: nowIso })
      .where(
        and(
          eq(communityMachine.id, epoch.machineId),
          eq(communityMachine.userId, epoch.userId),
          eq(communityMachine.status, "online"),
          currentEpochGuard,
        ),
      )
      .returning();
    if (fastRows.length > 0) {
      const machine = fastRows[0] as MachineRow;
      return {
        type: "transitioned",
        machine,
        priorLastSeenAt: null,
        priorAvailableRuntimes: machine.availableRuntimes,
        priorDaemonVersion: machine.daemonVersion,
        priorMetadata: machine.metadata,
        priorStatus: "online",
      };
    }
  }

  const existing = await db
    .select({ machine: communityMachine })
    .from(communityMachine)
    .innerJoin(
      communityMachineCredential,
      and(
        eq(communityMachineCredential.machineId, communityMachine.id),
        eq(communityMachineCredential.credentialHash, epoch.credentialHash),
        isNull(communityMachineCredential.revokedAt),
      ),
    )
    .where(
      and(
        eq(communityMachine.userId, epoch.userId),
        eq(communityMachine.id, epoch.machineId),
      ),
    )
    .limit(1);
  if (existing.length === 0) return { type: "stale_epoch" };

  const prior = existing[0]!.machine;
  let fastReadyMissed = false;
  const values = (() => {
    if (command.type === "ready") {
      const nextHostname = command.metadata.hostname ?? prior.hostname;
      const nextDisplayName = command.metadata.hostname !== undefined ? command.metadata.hostname : prior.displayName;
      const nextPlatform = command.metadata.platform ?? prior.platform;
      const nextArch = command.metadata.arch ?? prior.arch;
      const nextOsRelease = command.metadata.osRelease ?? prior.osRelease;
      const nextDaemonVersion = command.metadata.daemonVersion ?? prior.daemonVersion;
      const nextTimeZone = command.metadata.timeZone ?? prior.timeZone;
      const incomingFingerprint = normalizeDeviceFingerprint(command.metadata.deviceFingerprint);
      const nextDeviceFingerprint = prior.deviceFingerprint ?? incomingFingerprint ?? null;
      const nextMetadata = mergeMachineMetadata(
        prior.metadata,
        command.metadata.metadata,
        ["ownerSecurity"],
      );
      const nextAvailableRuntimes = command.metadata.availableRuntimes !== undefined
        ? command.metadata.availableRuntimes
        : prior.availableRuntimes;
      return {
        hostname: nextHostname,
        displayName: nextDisplayName,
        platform: nextPlatform,
        arch: nextArch,
        osRelease: nextOsRelease,
        daemonVersion: nextDaemonVersion,
        timeZone: nextTimeZone,
        deviceFingerprint: nextDeviceFingerprint,
        metadata: nextMetadata,
        availableRuntimes: nextAvailableRuntimes,
        status: "online" as const,
        lastSeenAt: nowIso,
        updatedAt: nowIso,
      };
    }
    return command.type === "renew"
      ? { status: "online" as const, lastSeenAt: nowIso, updatedAt: nowIso }
      : { status: "offline" as const, lastSeenAt: nowIso, updatedAt: nowIso };
  })();

  if (
    command.type === "ready"
    && prior.status === "online"
    && prior.lastSeenAt !== null
    && "hostname" in values
    && values.hostname === prior.hostname
    && values.displayName === prior.displayName
    && values.platform === prior.platform
    && values.arch === prior.arch
    && values.osRelease === prior.osRelease
    && values.daemonVersion === prior.daemonVersion
    && values.timeZone === prior.timeZone
    && values.deviceFingerprint === prior.deviceFingerprint
    && values.metadata === prior.metadata
    && JSON.stringify(values.availableRuntimes) === JSON.stringify(prior.availableRuntimes)
  ) {
    const priorLastSeenMs = Date.parse(prior.lastSeenAt);
    const nowMs = Date.parse(nowIso);
    if (
      Number.isFinite(priorLastSeenMs)
      && nowMs >= priorLastSeenMs
      && nowMs - priorLastSeenMs < MACHINE_READY_LAST_SEEN_THROTTLE_MS
    ) {
      return {
        type: "transitioned",
        machine: prior as MachineRow,
        priorLastSeenAt: prior.lastSeenAt,
        priorAvailableRuntimes: prior.availableRuntimes,
        priorDaemonVersion: prior.daemonVersion,
        priorMetadata: prior.metadata,
        priorStatus: "online",
      };
    }
    const fastReadyRows = await db
      .update(communityMachine)
      .set({ lastSeenAt: nowIso })
      .where(
        and(
          eq(communityMachine.id, prior.id),
          eq(communityMachine.status, "online"),
          currentEpochGuard,
        ),
      )
      .returning();
    if (fastReadyRows.length > 0) {
      return {
        type: "transitioned",
        machine: fastReadyRows[0] as MachineRow,
        priorLastSeenAt: prior.lastSeenAt,
        priorAvailableRuntimes: prior.availableRuntimes,
        priorDaemonVersion: prior.daemonVersion,
        priorMetadata: prior.metadata,
        priorStatus: "online",
      };
    }
    // 0 rows means either the epoch was revoked OR status concurrently flipped
    // offline between SELECT and UPDATE. Fall through to the full ready UPDATE
    // (with plan-quota check, without status='online') so a concurrent offline
    // race recovers instead of falsely kicking a live daemon with stale_epoch.
    fastReadyMissed = true;
  }

  const statusGuard = command.type === "close" || command.type === "expire"
    ? eq(communityMachine.status, "online")
    : undefined;
  const transition = db
    .update(communityMachine)
    .set(values)
    .where(
      and(
        eq(communityMachine.id, prior.id),
        statusGuard,
        command.type === "ready" || command.type === "renew"
          ? or(eq(communityMachine.status, "online"), sql`(
              SELECT COUNT(*) FROM community_machine online_machine
              WHERE online_machine.user_id = ${epoch.userId} AND online_machine.status = 'online'
            ) < ${machinesMaxForUserSql(epoch.userId)}`)
          : undefined,
        currentEpochGuard,
      ),
    )
    .returning();
  const shouldRecordFunnel = command.type === "ready" && prior.lastSeenAt === null;
  const rows = shouldRecordFunnel
    ? ((await db.batch([
        transition,
        recordRuntimeConnectedStatement(db, {
          ownerUserId: epoch.userId,
          machineId: epoch.machineId,
          credentialHash: epoch.credentialHash,
          now: nowIso,
        }),
      ] as any)) as any[])[0] as MachineRow[]
    : await transition;
  if (rows.length === 0) return { type: "stale_epoch" };

  return {
    type: "transitioned",
    machine: rows[0] as MachineRow,
    priorLastSeenAt: prior.lastSeenAt,
    priorAvailableRuntimes: prior.availableRuntimes,
    priorDaemonVersion: prior.daemonVersion,
    priorMetadata: prior.metadata,
    priorStatus: fastReadyMissed ? "offline" : ((prior.status as "online" | "offline") ?? "offline"),
  };
}

async function rotateMachineSessionEpoch(
  db: Database,
  command: Extract<MachineSessionEpochCommand, { type: "rotate" }>,
): Promise<Extract<MachineSessionEpochResult, { type: "rotated" }>> {
  const nowIso = new Date().toISOString();
  const tokenRows = await db
    .select({
      id: communityMachineToken.id,
      userId: communityMachineToken.userId,
      machineId: communityMachineToken.machineId,
      status: communityMachineToken.status,
      expiresAt: communityMachineToken.expiresAt,
    })
    .from(communityMachineToken)
    .where(eq(communityMachineToken.id, command.tokenId))
    .limit(1);
  if (tokenRows.length === 0) {
    throw new MachineSessionRotationError("unknown", "unknown token", "not_committed");
  }
  const token = tokenRows[0]!;
  if (token.status === "revoked") {
    throw new MachineSessionRotationError("revoked", "token already revoked", "unknown");
  }
  if (token.status === "active") {
    throw new MachineSessionRotationError("already_active", "token already activated", "unknown");
  }
  if (token.expiresAt <= nowIso) {
    throw new MachineSessionRotationError("expired", "token expired", "not_committed");
  }
  if (token.machineId && !command.expectedMachineId) {
    throw new MachineSessionRotationError(
      "expected_machine_required",
      "reconnect requires an explicit expected machine id; update @alook/daemon and retry",
      "not_committed",
    );
  }
  if (command.expectedMachineId !== undefined && token.machineId !== command.expectedMachineId) {
    throw new MachineSessionRotationError(
      "machine_mismatch",
      "reconnect token does not match the expected machine",
      "not_committed",
    );
  }

  const incomingFingerprint = normalizeDeviceFingerprint(command.metadata.deviceFingerprint);
  const matchedMachine = !token.machineId && incomingFingerprint
    ? await findMachineForDeviceFingerprint(db, token.userId, incomingFingerprint)
    : null;
  const resolvedTargetMachineId = token.machineId ?? matchedMachine?.id ?? null;

  if (!resolvedTargetMachineId) {
    await assertMachineCapacity(db, token.userId, "owned");
  } else if (token.machineId) {
    const machine = await db.select({ status: communityMachine.status }).from(communityMachine)
      .where(and(eq(communityMachine.id, token.machineId), eq(communityMachine.userId, token.userId))).limit(1);
    if (machine[0]?.status !== "online") await assertMachineCapacity(db, token.userId, "online");
  } else if (matchedMachine?.status !== "online") {
    await assertMachineCapacity(db, token.userId, "online");
  }

  const claimed = await db
    .update(communityMachineToken)
    .set({ status: "revoked", lastUsedAt: nowIso })
    .where(
      and(
        eq(communityMachineToken.id, command.tokenId),
        eq(communityMachineToken.status, "pending"),
      ),
    )
    .returning({ id: communityMachineToken.id });
  if (claimed.length === 0) {
    throw new MachineSessionRotationError(
      "already_active",
      "token no longer claimable",
      "unknown",
    );
  }

  let credential: Awaited<ReturnType<typeof mintCredential>>;
  try {
    credential = await mintCredential();
  } catch (error) {
    await restoreClaimedToken(db, command.tokenId);
    throw error;
  }

  const insertFreshMachine = async (): Promise<Extract<MachineSessionEpochResult, { type: "rotated" }>> => {
    let machine: MachineRow;
    try {
      machine = await insertOfflineMachine(db, token.userId, command.metadata, incomingFingerprint ?? null, nowIso);
      await db.insert(communityMachineCredential).values({
        userId: token.userId,
        machineId: machine.id,
        credentialHash: credential.hash,
        doName: credential.doName,
        createdAt: nowIso,
      });
    } catch (error) {
      await restoreClaimedToken(db, command.tokenId);
      if (isMachineLimitConstraint(error)) throw new MachineLimitReachedError(await getMachineCapacitySummary(db, token.userId));
      throw error;
    }
    return {
      type: "rotated",
      credential: credential.bearer,
      machineId: machine.id,
      userId: token.userId,
      revokedDoNames: [],
    };
  };

  if (!resolvedTargetMachineId) {
    return insertFreshMachine();
  }

  let prior: MachineRow | null = null;
  let revokedDoNames: string[] = [];
  try {
    const existing = await db
      .select()
      .from(communityMachine)
      .where(
        and(
          eq(communityMachine.userId, token.userId),
          eq(communityMachine.id, resolvedTargetMachineId),
        ),
      )
      .limit(1);
    if (existing.length === 0) {
      if (token.machineId) {
        throw new MachineSessionRotationError(
          "unknown",
          "reconnect token references missing machine",
          "unknown",
        );
      }
    } else {
      prior = existing[0] as MachineRow;
      const priorCredentials = await db
        .select({ doName: communityMachineCredential.doName })
        .from(communityMachineCredential)
        .where(
          and(
            eq(communityMachineCredential.machineId, resolvedTargetMachineId),
            isNull(communityMachineCredential.revokedAt),
          ),
        );
      revokedDoNames = priorCredentials.map((row) => row.doName);
    }
  } catch (error) {
    if (error instanceof MachineSessionRotationError && error.sessionOutcome === "unknown") {
      throw error;
    }
    await restoreClaimedToken(db, command.tokenId);
    throw error;
  }

  if (!prior) {
    try {
      await assertMachineCapacity(db, token.userId, "owned");
    } catch (error) {
      await restoreClaimedToken(db, command.tokenId);
      throw error;
    }
    return insertFreshMachine();
  }

  const hostname = command.metadata.hostname ?? prior.hostname;
  const updateMachine = db
    .update(communityMachine)
    .set({
      hostname,
      displayName: hostname,
      platform: command.metadata.platform ?? prior.platform,
      arch: command.metadata.arch ?? prior.arch,
      osRelease: command.metadata.osRelease ?? prior.osRelease,
      daemonVersion: command.metadata.daemonVersion ?? prior.daemonVersion,
      timeZone: command.metadata.timeZone ?? prior.timeZone,
      deviceFingerprint: prior.deviceFingerprint ?? incomingFingerprint ?? null,
      metadata: command.metadata.metadata !== undefined ? command.metadata.metadata : prior.metadata,
      availableRuntimes: command.metadata.availableRuntimes !== undefined
        ? command.metadata.availableRuntimes
        : prior.availableRuntimes,
      status: "offline",
      lastSeenAt: null,
      updatedAt: nowIso,
    })
    .where(
      and(
        eq(communityMachine.userId, token.userId),
        eq(communityMachine.id, resolvedTargetMachineId),
      ),
    )
    .returning();
  const revokeCredentials = db
    .update(communityMachineCredential)
    .set({ revokedAt: nowIso })
    .where(
      and(
        eq(communityMachineCredential.machineId, resolvedTargetMachineId),
        isNull(communityMachineCredential.revokedAt),
      ),
    );
  const insertCredential = db.insert(communityMachineCredential).values({
    userId: token.userId,
    machineId: resolvedTargetMachineId,
    credentialHash: credential.hash,
    doName: credential.doName,
    createdAt: nowIso,
  });
  const revokeRunnerKeys = db
    .update(communityAgentRunnerKey)
    .set({ revokedAt: nowIso })
    .where(
      and(
        eq(communityAgentRunnerKey.machineId, resolvedTargetMachineId),
        isNull(communityAgentRunnerKey.revokedAt),
      ),
    );
  // Once the batch is dispatched, a binding rejection is ambiguous: D1 may
  // have committed and the Worker may only have lost the response. Never
  // reopen the one-time token after dispatch; the client must fail closed and
  // mint a fresh reconnect token.
  await db.batch([
    updateMachine,
    revokeCredentials,
    insertCredential,
    revokeRunnerKeys,
  ]);

  // Commit boundary: after the batch resolves, do not await or inspect any
  // fallible result before reporting the newly committed epoch.
  return {
    type: "rotated",
    credential: credential.bearer,
    machineId: resolvedTargetMachineId,
    userId: token.userId,
    revokedDoNames,
  };
}

async function restoreClaimedToken(db: Database, tokenId: string): Promise<void> {
  await db
    .update(communityMachineToken)
    .set({ status: "pending", lastUsedAt: null })
    .where(eq(communityMachineToken.id, tokenId));
}

async function mintCredential(): Promise<{ bearer: string; hash: string; doName: string }> {
  const { nanoid } = await import("nanoid");
  const bearer = CREDENTIAL_PREFIX + nanoid(32);
  const hash = await hashCredential(bearer);
  return { bearer, hash, doName: doNameFromHash(hash) };
}

async function insertOfflineMachine(
  db: Database,
  userId: string,
  metadata: MachineMetadataInput,
  deviceFingerprint: string | null,
  nowIso: string,
): Promise<MachineRow> {
  const hostname = metadata.hostname ?? "";
  const rows = await db
    .insert(communityMachine)
    .values({
      userId,
      displayName: hostname,
      hostname,
      platform: metadata.platform ?? "",
      arch: metadata.arch ?? "",
      osRelease: metadata.osRelease ?? "",
      daemonVersion: metadata.daemonVersion ?? "",
      timeZone: metadata.timeZone ?? null,
      deviceFingerprint,
      metadata: metadata.metadata ?? null,
      availableRuntimes: metadata.availableRuntimes ?? [],
      status: "offline",
      lastSeenAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    })
    .returning();
  return rows[0] as MachineRow;
}

export type MachineSessionRotationErrorKind =
  | "unknown"
  | "expired"
  | "revoked"
  | "already_active"
  | "expected_machine_required"
  | "machine_mismatch";

export class MachineSessionRotationError extends Error {
  constructor(
    public readonly kind: MachineSessionRotationErrorKind,
    message: string,
    public readonly sessionOutcome: "not_committed" | "unknown",
  ) {
    super(message);
    this.name = "MachineSessionRotationError";
  }
}


function isMachineLimitConstraint(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes("MACHINE_LIMIT_REACHED")
    || (error.cause !== error && isMachineLimitConstraint(error.cause));
}
