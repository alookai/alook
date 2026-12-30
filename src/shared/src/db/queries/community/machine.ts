import { aliasedTable, and, eq, gt, lt, or, desc, inArray, isNull, exists, sql } from "drizzle-orm"
import { alias } from "drizzle-orm/sqlite-core";
import { jsonTextSet } from "../json-set";
import {
  communityMachineToken,
  communityMachine,
  communityMachineCredential,
  communityAgentRunnerKey,
  communityBotBinding,
  communityMachineBackendQuota,
} from "../../community-machine-schema";
import { user } from "../../schema";
import { communityServerMember, communityUserProfile } from "../../community-schema";
import { assertMachineCapacity } from "../product-plan";
import type { Database } from "../..";
import {
  BOT_ACTIVITY_PRESETS,
  isBotActivityActive,
  isBotActivityStatus,
} from "../../../community/bot-activity-presets";
import { extractMachineOwnerSecurity } from "../../../contracts/owner-auth-contract";
import { COMMUNITY_MACHINE_PAIR_TOKEN_TTL_MS } from "../../../constants";
import { isPresenceOnline } from "../../../lib/status";
import type {
  CommunityMachineRuntime,
  CommunityMachineSummary,
} from "../../../schemas";
import {
  DailyQuotaHistorySchema,
  type DailyQuotaHistoryEntry,
  type ProviderQuotaObservation,
  type ProviderQuotaSnapshot,
} from "../../../models/provider-telemetry";

// ---------------------------------------------------------------------------
// Credential hashing
// ---------------------------------------------------------------------------

const CREDENTIAL_PREFIX = "cmk_";
const RUNNER_KEY_PREFIX = "crk_";

/**
 * SHA-256 of the bearer, returned as lowercase hex (64 chars).
 *
 * The server stores this hash and never the plaintext bearer; the plaintext
 * only exists on the wire (Authorization header) and on the daemon's local
 * disk (credential.json). No KDF: the bearer is nanoid(32) ≈ 190 bits of
 * entropy, so a hash suffices for lookup — brute-force resistance from the
 * bearer itself.
 */
export async function hashCredential(bearer: string): Promise<string> {
  const bytes = new TextEncoder().encode(bearer);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const arr = Array.from(new Uint8Array(digest));
  return arr.map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * DO name suffix (first 32 hex chars of the credential hash = 128 bits).
 * Router uses this to name the Durable Object without a D1 lookup; the DO
 * still validates the full 64-hex hash on first accept.
 */
export function doNameFromHash(hash: string): string {
  return hash.slice(0, 32);
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

const COMMUNITY_MACHINE_PAIR_TOKEN_MIN_REUSE_MS = 5 * 60_000;

/**
 * Reuse an unexpired pending pairing token for the same user and mode when it
 * has at least 5 minutes left (without extending its TTL), or revoke any prior
 * pending token and mint a fresh one. `cmk_` credentials are unaffected and
 * only the ephemeral `cmt_` row is reused or replaced.
 *
 * `machineId` — when set, /activate treats this as a reconnect and reuses the
 * existing machine row. When null, /activate creates a fresh row.
 */
export async function createPairingToken(
  db: Database,
  userId: string,
  opts: { machineId?: string | null; forceNew?: boolean } = {}
): Promise<{ tokenId: string; expiresAt: string }> {
  const targetMachineId = opts.machineId ?? null;
  if (!targetMachineId) await assertMachineCapacity(db, userId, "owned");
  if (!opts.forceNew) {
    const existing = await db
      .select({
        id: communityMachineToken.id,
        machineId: communityMachineToken.machineId,
        expiresAt: communityMachineToken.expiresAt,
      })
      .from(communityMachineToken)
      .where(and(eq(communityMachineToken.userId, userId), eq(communityMachineToken.status, "pending")))
      .limit(1);
    const pending = existing[0];
    if (
      pending
      && (pending.machineId ?? null) === targetMachineId
      && pending.expiresAt > new Date(Date.now() + COMMUNITY_MACHINE_PAIR_TOKEN_MIN_REUSE_MS).toISOString()
    ) {
      return { tokenId: pending.id, expiresAt: pending.expiresAt };
    }
  }
  await db
    .update(communityMachineToken)
    .set({ status: "revoked" })
    .where(and(eq(communityMachineToken.userId, userId), eq(communityMachineToken.status, "pending")));
  const expiresAt = new Date(Date.now() + COMMUNITY_MACHINE_PAIR_TOKEN_TTL_MS).toISOString();
  const rows = await db
    .insert(communityMachineToken)
    .values({
      userId,
      machineId: targetMachineId,
      status: "pending",
      expiresAt,
    })
    .returning();
  const row = rows[0]!;
  return { tokenId: row.id, expiresAt: row.expiresAt };
}

/**
 * Reconnect flow — mint a new pending token bound to an existing machine
 * so /activate reuses the machine row instead of creating a new one.
 *
 * Preconditions: caller must have already verified the machine belongs to
 * the user; this function checks again to fail closed.
 */
export async function createReconnectPairingToken(
  db: Database,
  userId: string,
  machineId: string
): Promise<{ tokenId: string; expiresAt: string }> {
  const owned = await db
    .select({ id: communityMachine.id, status: communityMachine.status })
    .from(communityMachine)
    .where(
      and(
        eq(communityMachine.userId, userId),
        eq(communityMachine.id, machineId)
      )
    )
    .limit(1);
  if (owned.length === 0) {
    throw new Error("createReconnectPairingToken: machine not owned by user");
  }
  if (owned[0]!.status !== "online") await assertMachineCapacity(db, userId, "online");
  return createPairingToken(db, userId, { machineId });
}

/**
 * Atomic pending → active transition. Returns the row data if it was the
 * only winner; throws if the token isn't pending/expired/unknown.
 */
export async function claimPairingToken(
  db: Database,
  tokenId: string
): Promise<{ tokenId: string; userId: string }> {
  const nowIso = new Date().toISOString();
  const rows = await db
    .update(communityMachineToken)
    .set({ status: "active", lastUsedAt: nowIso })
    .where(
      and(
        eq(communityMachineToken.id, tokenId),
        eq(communityMachineToken.status, "pending"),
        gt(communityMachineToken.expiresAt, nowIso)
      )
    )
    .returning({ id: communityMachineToken.id, userId: communityMachineToken.userId });
  if (rows.length !== 1) {
    throw new Error("claimPairingToken: token not claimable");
  }
  return { tokenId: rows[0]!.id, userId: rows[0]!.userId };
}

export async function revokeToken(db: Database, tokenId: string): Promise<void> {
  await db
    .update(communityMachineToken)
    .set({ status: "revoked" })
    .where(eq(communityMachineToken.id, tokenId));
}

// ---------------------------------------------------------------------------
// Machine helpers
// ---------------------------------------------------------------------------

export interface MachineMetadataInput {
  hostname?: string;
  platform?: string;
  arch?: string;
  osRelease?: string;
  daemonVersion?: string;
  timeZone?: string;
  deviceFingerprint?: string | null;
  metadata?: string | null;
  /** Agent CLIs detected on the host. Pass `undefined` to leave unchanged. */
  availableRuntimes?: CommunityMachineRuntime[];
}

export interface MachineRow {
  id: string;
  userId: string;
  displayName: string;
  hostname: string;
  platform: string;
  arch: string;
  osRelease: string;
  daemonVersion: string;
  timeZone: string | null;
  deviceFingerprint: string | null;
  metadata: string | null;
  availableRuntimes: CommunityMachineRuntime[];
  /** Source of truth for machine presence — written by WsDurableObject. */
  status: "online" | "offline";
  lastSeenAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export async function listMachineBackendQuotasForUser(
  db: Database,
  userId: string,
): Promise<Map<string, Array<{
  quota: ProviderQuotaSnapshot;
  observedAt: string;
  timeZone?: string | null;
  dailyHistory?: DailyQuotaHistoryEntry[];
}>>> {
  const rows = await db
    .select({
      machineId: communityMachineBackendQuota.machineId,
      timeZone: communityMachine.timeZone,
      agentBackendId: communityMachineBackendQuota.agentBackendId,
      status: communityMachineBackendQuota.status,
      sourceEpoch: communityMachineBackendQuota.sourceEpoch,
      planName: communityMachineBackendQuota.planName,
      freshForSeconds: communityMachineBackendQuota.freshForSeconds,
      limits: communityMachineBackendQuota.limits,
      dailyHistory: communityMachineBackendQuota.dailyHistory,
      errorCode: communityMachineBackendQuota.errorCode,
      retryable: communityMachineBackendQuota.retryable,
      observedAt: communityMachineBackendQuota.observedAt,
    })
    .from(communityMachineBackendQuota)
    .innerJoin(communityMachine, eq(communityMachine.id, communityMachineBackendQuota.machineId))
    .where(eq(communityMachine.userId, userId));
  const byMachine = new Map<string, Array<{
    quota: ProviderQuotaSnapshot;
    observedAt: string;
    timeZone?: string | null;
    dailyHistory?: DailyQuotaHistoryEntry[];
  }>>();
  for (const row of rows) {
    const observation: ProviderQuotaObservation = row.status === "available"
      ? {
          status: "available",
          sourceEpoch: row.sourceEpoch,
          ...(row.planName ? { planName: row.planName } : {}),
          freshForSeconds: row.freshForSeconds ?? 1,
          limits: row.limits ?? [],
        }
      : {
          status: "error",
          sourceEpoch: row.sourceEpoch,
          code: (row.errorCode ?? "unavailable") as Extract<ProviderQuotaObservation, { status: "error" }>["code"],
          retryable: row.retryable ?? false,
        };
    const snapshots = byMachine.get(row.machineId) ?? [];
    const parsedHistory = row.dailyHistory ? DailyQuotaHistorySchema.safeParse(row.dailyHistory) : null;
    const dailyHistory = parsedHistory?.success && parsedHistory.data.length > 0
      ? parsedHistory.data
      : undefined;
    snapshots.push({
      quota: { agentBackendId: row.agentBackendId, observation },
      observedAt: row.observedAt,
      ...(row.timeZone ? { timeZone: row.timeZone } : {}),
      ...(dailyHistory ? { dailyHistory } : {}),
    });
    byMachine.set(row.machineId, snapshots);
  }
  return byMachine;
}

// ---------------------------------------------------------------------------
// Bot activity telemetry.
//
// Bot activity is stored on `community_user_profile.status_emoji`/`status_text`,
// the same fields humans set via `StatusEditor`. This is deliberate: consumers
// on the client never branch on "is this a bot" — one status pipeline covers
// both. The distinction is server-only: humans PATCH `/api/community/users/me/
// profile`, bots are written here by the WS DO on `agent_activity` frames.
// ---------------------------------------------------------------------------

/**
 * Coarse safety net for `agent_activity` frames dropped mid-disconnect: for
 * every bot bound to `machineId`, if the bot's persisted status currently
 * looks like a system-written bot-activity pill AND the daemon reports it is
 * NOT in `runningAgents`, flip its status to `Idle`. This only clears stuck
 * "still running" pills — the `running`-side transitions are covered by the
 * live `agent_activity` push on reconnect. Returns the list of bots that
 * actually changed, so the caller only fans out real transitions.
 *
 * Owner-set custom statuses on a bot (a hypothetical future feature) are NOT
 * touched — the `isBotActivityStatus` check requires an exact match against
 * the known emoji+text pairs the WS DO writes.
 */
type ReconciledBotActivityResult = Array<{
  botUserId: string;
  statusEmoji: string;
  statusText: string;
}> & { nonRunningBotIds?: string[] };

async function resetStaleBotActivityPresets<TEmoji extends string | null, TText extends string | null>(
  db: Database,
  scope: { machineId: string } | { botId: string },
  opts: {
    activeOnly: boolean;
    requireOfflineMachine?: boolean;
    requireInactiveBot?: boolean;
    skipUserIds?: ReadonlySet<string>;
    targetEmoji: TEmoji;
    targetText: TText;
  },
): Promise<Array<{ botUserId: string; statusEmoji: TEmoji; statusText: TText }> & { nonRunningBotIds?: string[] }> {
  const scopeWhere = "botId" in scope
    ? eq(communityBotBinding.userId, scope.botId)
    : opts.activeOnly
      ? and(eq(communityBotBinding.machineId, scope.machineId), eq(communityBotBinding.isActive, true))
      : eq(communityBotBinding.machineId, scope.machineId);
  const rows = await db
    .select({
      userId: communityBotBinding.userId,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(communityBotBinding)
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, communityBotBinding.userId))
    .where(scopeWhere);
  const nonRunningBotIds = rows.filter((r) => !opts.skipUserIds?.has(r.userId)).map((r) => r.userId);
  const attachNonRunning = <T extends Array<{ botUserId: string; statusEmoji: TEmoji; statusText: TText }>>(arr: T) => {
    Object.defineProperty(arr, "nonRunningBotIds", { value: nonRunningBotIds, enumerable: false });
    return arr as T & { nonRunningBotIds?: string[] };
  };
  const stale = rows.filter((r) => (
    !opts.skipUserIds?.has(r.userId)
    && !(r.statusEmoji === opts.targetEmoji && r.statusText === opts.targetText)
    && isBotActivityStatus(r.statusEmoji, r.statusText)
  ));
  if (stale.length === 0) return attachNonRunning([]);

  const staleStatuses = db.$with("stale_bot_statuses").as(
    db
      .select({
        userId: sql<string>`CAST(json_extract(value, '$[0]') AS TEXT)`.as("user_id"),
        statusEmoji: sql<string>`CAST(json_extract(value, '$[1]') AS TEXT)`.as("status_emoji"),
        statusText: sql<string>`CAST(json_extract(value, '$[2]') AS TEXT)`.as("status_text"),
      })
      .from(sql`json_each(${JSON.stringify(stale.map((row) => [row.userId, row.statusEmoji, row.statusText]))})`),
  );
  const updated = await db
    .with(staleStatuses)
    .update(communityUserProfile)
    .set({ statusEmoji: opts.targetEmoji, statusText: opts.targetText })
    .where(and(
      inArray(communityUserProfile.userId, db.select({ userId: staleStatuses.userId }).from(staleStatuses)),
      exists(
        db
          .select({ one: sql<number>`1` })
          .from(staleStatuses)
          .where(and(
            eq(staleStatuses.userId, communityUserProfile.userId),
            eq(staleStatuses.statusEmoji, communityUserProfile.statusEmoji),
            eq(staleStatuses.statusText, communityUserProfile.statusText),
          )),
      ),
      ...(opts.requireOfflineMachine && "machineId" in scope
        ? [exists(
            db
              .select({ one: sql<number>`1` })
              .from(communityMachine)
              .where(and(
                eq(communityMachine.id, scope.machineId),
                eq(communityMachine.status, "offline"),
              )),
          )]
        : []),
      ...(opts.requireInactiveBot && "botId" in scope
        ? [exists(
            db
              .select({ one: sql<number>`1` })
              .from(communityBotBinding)
              .where(and(
                eq(communityBotBinding.userId, scope.botId),
                eq(communityBotBinding.isActive, false),
              )),
          )]
        : []),
    ))
    .returning({ userId: communityUserProfile.userId });

  return attachNonRunning(updated.map((r) => ({
    botUserId: r.userId,
    statusEmoji: opts.targetEmoji,
    statusText: opts.targetText,
  })));
}

export async function reconcileBotActivityFromRunningAgents(
  db: Database,
  machineId: string,
  runningAgentIds: string[],
): Promise<ReconciledBotActivityResult> {
  const idle = BOT_ACTIVITY_PRESETS.idle;
  return resetStaleBotActivityPresets(db, { machineId }, {
    activeOnly: true,
    skipUserIds: new Set(runningAgentIds),
    targetEmoji: idle.emoji,
    targetText: idle.text,
  });
}

export async function clearBotActivityPresetsOnDisconnect(
  db: Database,
  machineId: string,
): Promise<Array<{ botUserId: string; statusEmoji: null; statusText: null }>> {
  return resetStaleBotActivityPresets(db, { machineId }, {
    activeOnly: false,
    requireOfflineMachine: true,
    targetEmoji: null,
    targetText: null,
  });
}

export async function clearBotActivityPresetOnDeactivate(
  db: Database,
  botId: string,
): Promise<Array<{ botUserId: string; statusEmoji: null; statusText: null }>> {
  return resetStaleBotActivityPresets(db, { botId }, {
    activeOnly: false,
    requireInactiveBot: true,
    targetEmoji: null,
    targetText: null,
  });
}

// ---------------------------------------------------------------------------
// Credential helpers — long-lived `cmk_` tokens the daemon dials with.
// ---------------------------------------------------------------------------

/**
 * Look up a credential by its sha256 hash (full 64 hex chars). Returns
 * null if unknown or revoked. Bumps `last_used_at` on hit (best-effort).
 */
const CREDENTIAL_LAST_USED_THROTTLE_MS = 5 * 60 * 1000;

export async function findCredentialByHash(
  db: Database,
  hash: string
): Promise<{
  credentialId: string;
  userId: string;
  machineId: string;
  credentialHash: string;
  doName: string;
} | null> {
  const rows = await db
    .select({
      id: communityMachineCredential.id,
      userId: communityMachineCredential.userId,
      machineId: communityMachineCredential.machineId,
      credentialHash: communityMachineCredential.credentialHash,
      doName: communityMachineCredential.doName,
      lastUsedAt: communityMachineCredential.lastUsedAt,
    })
    .from(communityMachineCredential)
    .innerJoin(user, eq(user.id, communityMachineCredential.userId))
    .where(
      and(
        eq(communityMachineCredential.credentialHash, hash),
        isNull(communityMachineCredential.revokedAt),
        isNull(user.deletedAt)
      )
    )
    .limit(1);
  if (rows.length === 0) return null;
  const row = rows[0]!;
  const nowMs = Date.now();
  const cutoffIso = new Date(nowMs - CREDENTIAL_LAST_USED_THROTTLE_MS).toISOString();
  if (!row.lastUsedAt || row.lastUsedAt < cutoffIso) {
    const nowIso = new Date(nowMs).toISOString();
    await db
      .update(communityMachineCredential)
      .set({ lastUsedAt: nowIso })
      .where(
        and(
          eq(communityMachineCredential.id, row.id),
          or(
            isNull(communityMachineCredential.lastUsedAt),
            lt(communityMachineCredential.lastUsedAt, cutoffIso),
          ),
        ),
      );
  }
  return {
    credentialId: row.id,
    userId: row.userId,
    machineId: row.machineId,
    credentialHash: row.credentialHash,
    doName: row.doName,
  };
}

/**
 * Convenience: verify a plaintext bearer by hashing it and looking up.
 * Callers should prefer `findCredentialByHash` when the hash is already
 * on hand (router path).
 */
export async function findActiveCredentialByBearer(
  db: Database,
  bearer: string
): Promise<{
  credentialId: string;
  userId: string;
  machineId: string;
  credentialHash: string;
  doName: string;
} | null> {
  if (!bearer.startsWith(CREDENTIAL_PREFIX)) return null;
  const hash = await hashCredential(bearer);
  return findCredentialByHash(db, hash);
}

/**
 * Return the live DO-name suffixes for a machine (typically one, but robust
 * to N historical credentials). Used by the WS DO push router when it needs
 * to route `bot:*` frames to the daemon's current DO.
 */
export async function getActiveDoNamesForMachine(
  db: Database,
  machineId: string
): Promise<string[]> {
  const rows = await db
    .select({ doName: communityMachineCredential.doName })
    .from(communityMachineCredential)
    .where(
      and(
        eq(communityMachineCredential.machineId, machineId),
        isNull(communityMachineCredential.revokedAt)
      )
    );
  return rows.map((r) => r.doName);
}

export async function getActiveDoNamesForMachines(
  db: Database,
  machineIds: readonly string[],
): Promise<Map<string, string[]>> {
  const uniqueIds = [...new Set(machineIds.filter(Boolean))];
  const byMachine = new Map<string, string[]>();
  if (uniqueIds.length === 0) return byMachine;
  const targetMachineIds = jsonTextSet(db, uniqueIds).as("target_machine_ids");
  const rows = await db
    .select({
      machineId: communityMachineCredential.machineId,
      doName: communityMachineCredential.doName,
    })
    .from(targetMachineIds)
    .crossJoin(communityMachineCredential)
    .where(
      and(
        eq(communityMachineCredential.machineId, targetMachineIds.value),
        isNull(communityMachineCredential.revokedAt),
      ),
    );
  for (const row of rows) {
    const list = byMachine.get(row.machineId);
    if (list) list.push(row.doName);
    else byMachine.set(row.machineId, [row.doName]);
  }
  return byMachine;
}

/**
 * Soft-revoke every active credential for a machine. Returns the DO-name
 * suffixes of the revoked credentials so the caller can force-close each
 * live WS Durable Object (the DO is keyed by `sha256(bearer).slice(0,32)`).
 */
export async function revokeCredentialsForMachine(
  db: Database,
  userId: string,
  machineId: string
): Promise<{ doNames: string[] }> {
  const rows = await db
    .update(communityMachineCredential)
    .set({ revokedAt: new Date().toISOString() })
    .where(
      and(
        eq(communityMachineCredential.userId, userId),
        eq(communityMachineCredential.machineId, machineId),
        isNull(communityMachineCredential.revokedAt)
      )
    )
    .returning({ doName: communityMachineCredential.doName });
  return { doNames: rows.map((r) => r.doName) };
}

/**
 * Mint a per-agent runner key.
 *
 * Idempotency caveat: because the server only stores sha256(bearer), a
 * prior plaintext bearer for (machineId, agentId) can't be handed back on
 * a repeat call. Instead this function hard-deletes any prior row for the
 * scope and inserts a fresh bearer — so each call yields a usable
 * plaintext. Callers that had a stale bearer cached will need to re-cache.
 */
export async function mintAgentRunnerKey(
  db: Database,
  { userId, machineId, agentId }: { userId: string; machineId: string; agentId: string }
): Promise<{ runnerKey: string; existed: boolean }> {
  const { nanoid } = await import("nanoid");
  const bearer = RUNNER_KEY_PREFIX + nanoid(32);
  const runnerKeyHash = await hashCredential(bearer);
  const doName = doNameFromHash(runnerKeyHash);
  const now = new Date().toISOString();
  const deleteExisting = db
    .delete(communityAgentRunnerKey)
    .where(
      and(
        eq(communityAgentRunnerKey.userId, userId),
        eq(communityAgentRunnerKey.machineId, machineId),
        eq(communityAgentRunnerKey.agentId, agentId),
        isNull(communityAgentRunnerKey.revokedAt)
      )
    )
    .returning({ id: communityAgentRunnerKey.id });
  const insertNew = db.insert(communityAgentRunnerKey).values({
    userId,
    machineId,
    agentId,
    runnerKeyHash,
    doName,
    createdAt: now,
  });
  const [deleted] = (await db.batch([deleteExisting, insertNew] as any)) as [
    Array<{ id: string }>,
    unknown,
  ];
  return { runnerKey: bearer, existed: Array.isArray(deleted) && deleted.length > 0 };
}

/**
 * Soft-revoke every active `crk_` for a machine. Called from machine delete
 * and reconnect (where `cmk_` is rotated but `machineId` stays stable) so
 * stale runner keys don't outlive the credential that authorized them.
 */
export async function revokeRunnerKeysForMachine(
  db: Database,
  machineId: string
): Promise<{ doNames: string[] }> {
  const rows = await db
    .update(communityAgentRunnerKey)
    .set({ revokedAt: new Date().toISOString() })
    .where(
      and(
        eq(communityAgentRunnerKey.machineId, machineId),
        isNull(communityAgentRunnerKey.revokedAt)
      )
    )
    .returning({ doName: communityAgentRunnerKey.doName });
  return { doNames: rows.map((r) => r.doName) };
}

export async function findActiveAgentRunnerKeyByBearer(
  db: Database,
  bearer: string
): Promise<{
  userId: string;
  machineId: string;
  agentId: string;
  runnerKeyHash: string;
  doName: string;
  botUser: { isBot: boolean; deletedAt: string | null } | null;
  binding: { machineId: string; isActive: boolean } | null;
} | null> {
  if (!bearer.startsWith(RUNNER_KEY_PREFIX)) return null;
  const hash = await hashCredential(bearer);
  type RunnerKeyAuthRow = {
    userId: string;
    machineId: string;
    agentId: string;
    runnerKeyHash: string;
    doName: string;
    botId: string | null;
    botIsBot: boolean | null;
    botDeletedAt: string | null;
    bindingMachineId: string | null;
    bindingIsActive: boolean | null;
  };
  const botUser = aliasedTable(user, "bot_user");
  const rows = (await db
    .select({
      userId: communityAgentRunnerKey.userId,
      machineId: communityAgentRunnerKey.machineId,
      agentId: communityAgentRunnerKey.agentId,
      runnerKeyHash: communityAgentRunnerKey.runnerKeyHash,
      doName: communityAgentRunnerKey.doName,
      botId: botUser.id,
      botIsBot: botUser.isBot,
      botDeletedAt: botUser.deletedAt,
      bindingMachineId: communityBotBinding.machineId,
      bindingIsActive: communityBotBinding.isActive,
    })
    .from(communityAgentRunnerKey)
    .innerJoin(user, eq(user.id, communityAgentRunnerKey.userId))
    .leftJoin(botUser, eq(botUser.id, communityAgentRunnerKey.agentId))
    .leftJoin(communityBotBinding, eq(communityBotBinding.userId, communityAgentRunnerKey.agentId))
    .where(
      and(
        eq(communityAgentRunnerKey.runnerKeyHash, hash),
        isNull(communityAgentRunnerKey.revokedAt),
        isNull(user.deletedAt),
      )
    )
    .limit(1)) as RunnerKeyAuthRow[];
  if (rows.length === 0) return null;
  const row = rows[0]!;
  return {
    userId: row.userId,
    machineId: row.machineId,
    agentId: row.agentId,
    runnerKeyHash: row.runnerKeyHash,
    doName: row.doName,
    botUser: row.botId === null
      ? null
      : { isBot: Boolean(row.botIsBot), deletedAt: row.botDeletedAt ?? null },
    binding: row.bindingMachineId === null
      ? null
      : { machineId: row.bindingMachineId, isActive: Boolean(row.bindingIsActive) },
  };
}

// ---------------------------------------------------------------------------
// Machine listing / delete
// ---------------------------------------------------------------------------

export async function getMachineByIdForUser(
  db: Database,
  userId: string,
  machineId: string
): Promise<MachineRow | null> {
  const rows = await db
    .select()
    .from(communityMachine)
    .where(
      and(
        eq(communityMachine.userId, userId),
        eq(communityMachine.id, machineId)
      )
    )
    .limit(1);
  return rows.length ? (rows[0] as MachineRow) : null;
}

export async function listMachinesForUser(
  db: Database,
  userId: string
): Promise<CommunityMachineSummary[]> {
  const rows = await db
    .select()
    .from(communityMachine)
    .where(eq(communityMachine.userId, userId))
    .orderBy(desc(communityMachine.updatedAt));
  return rows.map((r) => toSummary(r as MachineRow));
}

export async function deleteMachineForUser(
  db: Database,
  userId: string,
  machineId: string
): Promise<MachineRow | null> {
  const rows = await db
    .delete(communityMachine)
    .where(
      and(
        eq(communityMachine.userId, userId),
        eq(communityMachine.id, machineId)
      )
    )
    .returning();
  return rows.length ? (rows[0] as MachineRow) : null;
}

export function toSummary(row: MachineRow): CommunityMachineSummary {
  const ownerSecurity = extractMachineOwnerSecurity(row.metadata);
  return {
    id: row.id,
    hostname: row.hostname,
    displayName: row.displayName,
    platform: row.platform,
    arch: row.arch,
    osRelease: row.osRelease,
    daemonVersion: row.daemonVersion,
    lastSeenAt: row.lastSeenAt,
    status: (row.status as "online" | "offline") ?? "offline",
    availableRuntimes: row.availableRuntimes,
    ...(ownerSecurity ? { ownerSecurity } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Read-path counterpart to `listBotsForMachine` (`bot.ts`) — given a bot's
 * `user.id`, answer whether it's currently online by following its
 * `communityBotBinding` to the bound machine's `status` column. A bot has no
 * WebSocket of its own (see `ws-durable.ts`'s `/check-user-online`), so
 * `status` on the bound machine IS the bot's presence, unlike a human where
 * presence is a live-socket check.
 */
export async function isBotOnline(db: Database, botUserId: string): Promise<boolean> {
  const rows = await db
    .select({ status: communityMachine.status })
    .from(communityBotBinding)
    .innerJoin(communityMachine, eq(communityMachine.id, communityBotBinding.machineId))
    .innerJoin(user, eq(user.id, communityBotBinding.userId))
    // Mirrors `listBotsForMachine`'s guards: a tombstoned or non-bot user
    // must never read back as online even if the binding row is still live.
    // The `isBot=true` check is defense-in-depth against a data-integrity
    // slip (nanoid re-issue, migration bug) putting a human user id into
    // `communityBotBinding` — the binding rows are supposed to be
    // bot-only, and this predicate should fail-closed if that invariant
    // ever slips rather than silently misattributing machine presence to
    // a human.
    .where(
      and(
        eq(communityBotBinding.userId, botUserId),
        eq(communityBotBinding.isActive, true),
        isNull(user.deletedAt),
        eq(user.isBot, true),
      ),
    )
    .limit(1);
  return rows.length > 0 && isPresenceOnline(rows[0]!.status);
}

export type BotSnapshotStatus = {
  userId: string;
  statusEmoji: string | null;
  statusText: string | null;
};

function toActiveBotSnapshotStatus(
  userId: string,
  statusEmoji: string | null,
  statusText: string | null,
): BotSnapshotStatus | null {
  const emoji = statusEmoji ?? null;
  const text = statusText ? statusText : null;
  return isBotActivityActive(emoji, text)
    ? { userId, statusEmoji: emoji, statusText: text }
    : null;
}

export async function getBotPresenceStates(
  db: Database,
  userIds: readonly string[],
): Promise<{
  botUserIds: Set<string>;
  onlineBotUserIds: Set<string>;
  botStatuses: BotSnapshotStatus[];
}> {
  const uniqueIds = [...new Set(userIds.filter(Boolean))];
  if (uniqueIds.length === 0) {
    return { botUserIds: new Set(), onlineBotUserIds: new Set(), botStatuses: [] };
  }
  const rows = await db
    .select({
      userId: user.id,
      isBot: user.isBot,
      deletedAt: user.deletedAt,
      status: communityMachine.status,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
    })
    .from(user)
    .leftJoin(
      communityBotBinding,
      and(
        eq(communityBotBinding.userId, user.id),
        eq(communityBotBinding.isActive, true),
      ),
    )
    .leftJoin(
      communityMachine,
      eq(communityMachine.id, communityBotBinding.machineId),
    )
    .leftJoin(
      communityUserProfile,
      eq(communityUserProfile.userId, user.id),
    )
    .where(inArray(user.id, jsonTextSet(db, uniqueIds)));
  const botUserIds = new Set<string>();
  const onlineBotUserIds = new Set<string>();
  const botStatuses: BotSnapshotStatus[] = [];
  for (const row of rows) {
    if (!row.isBot) continue;
    botUserIds.add(row.userId);
    if (row.deletedAt === null && row.status !== null && isPresenceOnline(row.status)) {
      onlineBotUserIds.add(row.userId);
      const activeStatus = toActiveBotSnapshotStatus(row.userId, row.statusEmoji, row.statusText);
      if (activeStatus) botStatuses.push(activeStatus);
    }
  }
  return { botUserIds, onlineBotUserIds, botStatuses };
}

export async function listServerBotPresenceAndStatuses(
  db: Database,
  serverId: string,
  viewerId?: string,
): Promise<{
  botUserIds: string[];
  visibleBotUserIds: string[];
  onlineBotUserIds: string[];
  botStatuses: BotSnapshotStatus[];
}> {
  const ownerUser = alias(user, "srv_bot_pres_owner_user");
  const ownerMember = alias(communityServerMember, "srv_bot_pres_owner_member");
  const rows = await db
    .select({
      userId: user.id,
      ownerUserId: user.ownerUserId,
      deletedAt: user.deletedAt,
      isActive: communityBotBinding.isActive,
      status: communityMachine.status,
      statusEmoji: communityUserProfile.statusEmoji,
      statusText: communityUserProfile.statusText,
      ownerHideMyBots: communityServerMember.hideMyBots,
      ownerActiveId: sql<string | null>`${ownerUser.id}`.as("owner_active_id"),
      ownerMemberId: sql<string | null>`${ownerMember.id}`.as("owner_member_id"),
    })
    .from(communityServerMember)
    .innerJoin(user, eq(user.id, communityServerMember.userId))
    .leftJoin(ownerUser, and(eq(ownerUser.id, user.ownerUserId), isNull(ownerUser.deletedAt)))
    .leftJoin(
      ownerMember,
      and(eq(ownerMember.serverId, communityServerMember.serverId), eq(ownerMember.userId, user.ownerUserId)),
    )
    .leftJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .leftJoin(communityMachine, eq(communityMachine.id, communityBotBinding.machineId))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .where(and(eq(communityServerMember.serverId, serverId), sql`+${user.isBot} = 1`));
  const botUserIds: string[] = [];
  const onlineBotUserIds: string[] = [];
  const visibleBotUserIds: string[] = [];
  const botStatuses: BotSnapshotStatus[] = [];
  for (const row of rows) {
    botUserIds.push(row.userId);
    const hasValidOwner = row.ownerUserId !== null
      && row.ownerUserId !== row.userId
      && row.ownerActiveId !== null
      && row.ownerMemberId !== null;
    const isVisibleBot = hasValidOwner
      && (row.ownerHideMyBots === false || (viewerId !== undefined && row.ownerUserId === viewerId));
    if (isVisibleBot) visibleBotUserIds.push(row.userId);
    if (row.deletedAt === null && row.isActive === true && row.status !== null && isPresenceOnline(row.status)) {
      onlineBotUserIds.push(row.userId);
      if (isVisibleBot) {
        const activeStatus = toActiveBotSnapshotStatus(row.userId, row.statusEmoji, row.statusText);
        if (activeStatus) botStatuses.push(activeStatus);
      }
    }
  }
  return { botUserIds, visibleBotUserIds, onlineBotUserIds, botStatuses };
}

export async function listOwnedBotIds(
  db: Database,
  ownerId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .where(and(
      eq(user.isBot, true),
      eq(user.ownerUserId, ownerId),
      isNull(user.deletedAt),
    ));
  return rows.map((row) => row.id);
}
