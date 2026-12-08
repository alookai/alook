/**
 * Community bots — first-class community identities owned by users, bound to
 * a paired machine + runtime.
 *
 * ── Ownership scoping invariant ─────────────────────────────────────────────
 *
 * Every read/write on bot state MUST scope by `ownerUserId` in its WHERE
 * clause. No post-hoc ownership checks anywhere.
 *
 * D1 batches do NOT roll back on zero-row matches — only on statement error.
 * A multi-statement batch where statement 1 no-ops on
 * `WHERE id = :botId AND ownerUserId = :ctx.userId` while statements 2/3 use
 * plain `WHERE userId = :botId` would let a cross-owner call vandalize the
 * victim's state. Every batch statement carries the `ownerUserId` predicate
 * independently, via subquery.
 *
 * After each batch, inspect the primary statement's `changes`. Zero rows →
 * return null / 404 at the route. The victim's state must be untouched.
 */

import { type SQL, aliasedTable, and, desc, eq, exists, gt, gte, inArray, isNull, lt, ne, notInArray, or, sql } from "drizzle-orm";
import { user } from "../../schema";
import { jsonTextSet } from "../json-set";
import {
  communityBotBinding,
  communityAgentRunnerKey,
} from "../../community-machine-schema";
import {
  communityBotChannelFollow,
  communityServerMember,
  communityUserProfile,
  communityReadState,
  communityBotDailyTokenUsage,
  communityBotActivityEvent,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityReadStateRevision,
} from "../../community-schema";
import {
  DailyUsageBreakdownListSchema,
  type DailyUsageBreakdownEntry,
  type DailyUsageSnapshot,
} from "../../../models/provider-telemetry";
import type { AgentModelReport, StoredModelObservation } from "../../../models/model-observation";
import { communityMachine } from "../../community-machine-schema";
import type { Database } from "../..";
import { communityBotSyntheticEmail } from "../../../constants";
import { withUniqueDiscriminator } from "../user";
import { nanoid } from "nanoid";
import type { ReasoningEffort } from "../../../runtime-config";
import { CommunityMachineRuntimeSchema, type CommunityMachineRuntime } from "../../../schemas";
import { getBotCapacitySummary } from "../product-plan";
import type { BotCapacitySummary } from "../../../billing/product-entitlements";
import { isPresenceOnline } from "../../../lib/status";
import { channelReadableSql } from "./channel";
import { dmPeerReadableSql } from "./dm";
import { CHANNEL_TRAITS, reachIsParticipantSet } from "../../../lib/community-roles";

export type BotRow = {
  id: string;
  name: string;
  discriminator: string;
  image: string | null;
  avatarVersion: number;
  ownerUserId: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  /**
   * ISO timestamp of the bot's last "refresh context" (a `nap` or owner
   * `session_reset`), or null if it has never refreshed. Written only at the
   * nap/session_reset audit chokepoint — a monotonic historical fact.
   */
  lastRefreshContextAt: string | null;
};

export type BotBinding = {
  userId: string;
  machineId: string;
  runtime: string;
  instruction: string;
  modelName: string | null;
  reasoningEffort: ReasoningEffort | null;
  runtimeConfigRevision: number;
  isActive: boolean;
  createdAt: string;
};

const BOT_ENTITLEMENT_LIMIT_ERROR = "BOT_ENTITLEMENT_LIMIT_REACHED";

export function isBotEntitlementLimitError(error: unknown): boolean {
  return error instanceof Error && error.message.includes(BOT_ENTITLEMENT_LIMIT_ERROR);
}

export async function listBotsForOwner(
  db: Database,
  ownerId: string
): Promise<Array<BotRow & {
  machineId: string;
  runtime: string;
  modelName: string | null;
  reasoningEffort: ReasoningEffort | null;
  runtimeConfigRevision: number;
  isActive: boolean;
  presence: "online" | "offline";
  tokenUsageTimeZone: string | null;
  modelObservation?: StoredModelObservation;
}>> {
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      ownerUserId: user.ownerUserId,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      lastRefreshContextAt: user.lastRefreshContextAt,
      description: communityUserProfile.aboutMe,
      machineId: communityBotBinding.machineId,
      runtime: communityBotBinding.runtime,
      modelName: communityBotBinding.modelName,
      reasoningEffort: communityBotBinding.reasoningEffort,
      runtimeConfigRevision: communityBotBinding.runtimeConfigRevision,
      isActive: communityBotBinding.isActive,
      machineStatus: communityMachine.status,
      tokenUsageTimeZone: communityMachine.timeZone,
      modelObservation: communityBotBinding.modelObservation,
    })
    .from(user)
    .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .innerJoin(communityMachine, eq(communityMachine.id, communityBotBinding.machineId))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .where(
      and(
        eq(user.isBot, true),
        eq(user.ownerUserId, ownerId),
        isNull(user.deletedAt)
      )
    );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    discriminator: r.discriminator,
    image: r.image,
    avatarVersion: r.avatarVersion,
    ownerUserId: r.ownerUserId!,
    description: r.description ?? "",
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    lastRefreshContextAt: r.lastRefreshContextAt ?? null,
    machineId: r.machineId,
    runtime: r.runtime,
    modelName: r.modelName ?? null,
    reasoningEffort: r.reasoningEffort ?? null,
    runtimeConfigRevision: r.runtimeConfigRevision ?? 0,
    isActive: r.isActive,
    presence: r.isActive && isPresenceOnline(r.machineStatus) ? "online" : "offline",
    tokenUsageTimeZone: r.tokenUsageTimeZone ?? null,
    ...(r.modelObservation?.machineId === r.machineId && r.modelObservation.backendId === r.runtime
      ? { modelObservation: r.modelObservation } : {}),
  }));
}

export async function recordBotModelObservation(
  db: Database,
  ownerUserId: string,
  machineId: string,
  report: AgentModelReport,
): Promise<void> {
  const observedAt = new Date(report.observedAt).toISOString();
  await db.update(communityBotBinding)
    .set({ modelObservation: { ...report, observedAt, machineId } })
    .where(and(
      eq(communityBotBinding.userId, report.agentId),
      eq(communityBotBinding.machineId, machineId),
      eq(communityBotBinding.runtime, report.backendId),
      eq(communityBotBinding.runtimeConfigRevision, report.runtimeConfigRevision),
      eq(communityBotBinding.isActive, true),
      exists(db.select({ id: user.id }).from(user).where(and(
        eq(user.id, report.agentId), eq(user.ownerUserId, ownerUserId), eq(user.isBot, true), isNull(user.deletedAt),
      ))),
      or(isNull(communityBotBinding.modelObservation),
        sql`json_extract(${communityBotBinding.modelObservation}, '$.observedAt') < ${observedAt}`),
    ));
}

function parseStoredUsageBreakdowns(raw: string | null): DailyUsageBreakdownEntry[] | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const validated = DailyUsageBreakdownListSchema.safeParse(parsed);
  if (!validated.success || validated.data.length === 0) return undefined;
  return [...validated.data].sort(
    (a, b) => a.backendId.localeCompare(b.backendId) || (a.model ?? "").localeCompare(b.model ?? ""),
  );
}

export async function getBotDailyTokenUsageForOwner(
  db: Database,
  ownerId: string,
  sinceDay: string,
): Promise<Map<string, DailyUsageSnapshot[]>> {
  const rows = await db
    .select({
      botId: communityBotDailyTokenUsage.botId,
      day: communityBotDailyTokenUsage.day,
      inputTokens: communityBotDailyTokenUsage.inputTokens,
      outputTokens: communityBotDailyTokenUsage.outputTokens,
      cacheTokens: communityBotDailyTokenUsage.cacheTokens,
      activeMs: communityBotDailyTokenUsage.activeMs,
      breakdowns: communityBotDailyTokenUsage.breakdowns,
    })
    .from(communityBotDailyTokenUsage)
    .innerJoin(user, eq(user.id, communityBotDailyTokenUsage.botId))
    .where(and(
      eq(user.ownerUserId, ownerId),
      eq(user.isBot, true),
      isNull(user.deletedAt),
      gte(communityBotDailyTokenUsage.day, sinceDay),
    ));
  const byBot = new Map<string, DailyUsageSnapshot[]>();
  for (const row of rows) {
    const snapshots = byBot.get(row.botId) ?? [];
    const breakdowns = parseStoredUsageBreakdowns(row.breakdowns);
    snapshots.push({
      botId: row.botId,
      day: row.day,
      metrics: {
        input: row.inputTokens,
        output: row.outputTokens,
        cache: row.cacheTokens,
        ...(row.activeMs !== null ? { activeMs: row.activeMs } : {}),
      },
      ...(breakdowns ? { breakdowns } : {}),
    });
    byBot.set(row.botId, snapshots);
  }
  for (const snapshots of byBot.values()) snapshots.sort((a, b) => a.day.localeCompare(b.day));
  return byBot;
}

export async function getBotOwnedBy(
  db: Database,
  botId: string,
  ownerId: string
): Promise<(BotRow & {
  machineId: string | null;
  runtime: string | null;
  modelName: string | null;
  reasoningEffort: ReasoningEffort | null;
  runtimeConfigRevision: number;
  isActive: boolean;
  avatarObjectKey: string | null;
}) | null> {
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      image: user.image,
      avatarVersion: user.avatarVersion,
      avatarObjectKey: user.avatarObjectKey,
      ownerUserId: user.ownerUserId,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      lastRefreshContextAt: user.lastRefreshContextAt,
      description: communityUserProfile.aboutMe,
      machineId: communityBotBinding.machineId,
      runtime: communityBotBinding.runtime,
      modelName: communityBotBinding.modelName,
      reasoningEffort: communityBotBinding.reasoningEffort,
      runtimeConfigRevision: communityBotBinding.runtimeConfigRevision,
      isActive: communityBotBinding.isActive,
    })
    .from(user)
    .leftJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .where(
      and(
        eq(user.id, botId),
        eq(user.isBot, true),
        // Unary `+` keeps SQLite on PK `user(id=?)` instead of scanning
        // `idx_user_ownerUserId_isBot(ownerUserId, isBot)` and filtering `id` post-seek.
        sql`+${user.ownerUserId} = ${ownerId}`,
        isNull(user.deletedAt)
      )
    )
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    name: r.name,
    discriminator: r.discriminator,
    image: r.image,
    avatarVersion: r.avatarVersion,
    avatarObjectKey: r.avatarObjectKey,
    ownerUserId: r.ownerUserId!,
    description: r.description ?? "",
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    lastRefreshContextAt: r.lastRefreshContextAt ?? null,
    machineId: r.machineId ?? null,
    runtime: r.runtime ?? null,
    modelName: r.modelName ?? null,
    reasoningEffort: r.reasoningEffort ?? null,
    runtimeConfigRevision: r.runtimeConfigRevision ?? 0,
    isActive: r.isActive ?? false,
  };
}

/**
 * Public-read projection for the canonical bot-avatar door.
 *
 * This is the deliberate non-owner exception: authenticated server members
 * and DM peers may render a live bot's avatar. The predicate still fails
 * closed for missing, human, and tombstoned user rows, and the projection is
 * intentionally limited to the two fields the door needs.
 */
export async function getLiveBotAvatar(
  db: Database,
  botId: string
): Promise<{
  id: string;
  image: string | null;
  avatarVersion: number;
  avatarObjectKey: string | null;
} | null> {
  const rows = await db
    .select({
      id: user.id,
      image: user.image,
      avatarVersion: user.avatarVersion,
      avatarObjectKey: user.avatarObjectKey,
    })
    .from(user)
    .where(
      and(
        eq(user.id, botId),
        eq(user.isBot, true),
        isNull(user.deletedAt)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function publishOwnedBotAvatar(
  db: Database,
  botId: string,
  ownerId: string,
  input: { objectKey: string; stableUrl: string },
): Promise<{
  previous: { avatarVersion: number; avatarObjectKey: string | null };
  current: {
    id: string;
    image: string | null;
    avatarVersion: number;
    avatarObjectKey: string | null;
  };
} | null> {
  const ownerScopedIds = db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.id, botId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true),
        isNull(user.deletedAt),
      ),
    );
  const before = db
    .select({
      avatarVersion: user.avatarVersion,
      avatarObjectKey: user.avatarObjectKey,
    })
    .from(user)
    .where(inArray(user.id, ownerScopedIds))
    .limit(1);
  const publish = db
    .update(user)
    .set({
      image: input.stableUrl,
      avatarVersion: sql`${user.avatarVersion} + 1`,
      avatarObjectKey: input.objectKey,
      updatedAt: new Date().toISOString(),
    })
    .where(inArray(user.id, ownerScopedIds))
    .returning({
      id: user.id,
      image: user.image,
      avatarVersion: user.avatarVersion,
      avatarObjectKey: user.avatarObjectKey,
    });
  const results = (await db.batch([before, publish] as any)) as any[];
  const previous = Array.isArray(results[0]) ? results[0][0] : undefined;
  const current = Array.isArray(results[1]) ? results[1][0] : undefined;
  return previous && current ? { previous, current } : null;
}

export async function getBotBinding(
  db: Database,
  botId: string
): Promise<{
  machineId: string;
  machineTimeZone: string | null;
  runtime: string;
  modelName: string | null;
  reasoningEffort: ReasoningEffort | null;
  runtimeConfigRevision: number;
  isActive: boolean;
} | null> {
  const rows = await db
    .select({
      machineId: communityBotBinding.machineId,
      machineTimeZone: communityMachine.timeZone,
      runtime: communityBotBinding.runtime,
      modelName: communityBotBinding.modelName,
      reasoningEffort: communityBotBinding.reasoningEffort,
      runtimeConfigRevision: communityBotBinding.runtimeConfigRevision,
      isActive: communityBotBinding.isActive,
    })
    .from(communityBotBinding)
    .leftJoin(communityMachine, eq(communityMachine.id, communityBotBinding.machineId))
    .where(eq(communityBotBinding.userId, botId))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    machineId: r.machineId,
    machineTimeZone: r.machineTimeZone ?? null,
    runtime: r.runtime,
    modelName: r.modelName ?? null,
    reasoningEffort: r.reasoningEffort ?? null,
    runtimeConfigRevision: r.runtimeConfigRevision ?? 0,
    isActive: r.isActive,
  };
}

function ownerScopedBotIds(
  db: Database,
  botId: string,
  ownerId: string,
  isActive: boolean,
) {
  return db
    .select({ id: user.id })
    .from(user)
    .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(
      and(
        eq(user.id, botId),
        sql`+${user.ownerUserId} = ${ownerId}`,
        eq(user.isBot, true),
        isNull(user.deletedAt),
        eq(communityBotBinding.isActive, isActive),
      ),
    );
}

function activationCursorCatchupBuilder(
  db: Database,
  botId: string,
  ownerId: string,
) {
  const message = aliasedTable(communityMessage, "activation_message");
  const latestMessage = aliasedTable(communityMessage, "activation_latest_message");
  const channel = aliasedTable(communityChannel, "activation_channel");
  const serverIds = db.select({ id: communityServerMember.serverId })
    .from(communityServerMember).where(eq(communityServerMember.userId, botId));
  const accessChannelIds = db.select({ id: communityChannelMember.channelId })
    .from(communityChannelMember).where(and(eq(communityChannelMember.userId, botId), eq(communityChannelMember.relation, "access")));
  const notifyChannelIds = db.select({ id: communityChannelMember.channelId })
    .from(communityChannelMember).where(and(eq(communityChannelMember.userId, botId), eq(communityChannelMember.relation, "notify")));
  const participantTypes = Object.keys(CHANNEL_TRAITS).filter(reachIsParticipantSet);
  const latestSequencedId = db
    .select({ id: latestMessage.id })
    .from(latestMessage)
    .where(and(eq(latestMessage.channelId, channel.id), gt(latestMessage.seq, 0)))
    .orderBy(desc(latestMessage.seq))
    .limit(1);
  const latestLegacyId = db
    .select({ id: latestMessage.id })
    .from(latestMessage)
    .where(and(eq(latestMessage.channelId, channel.id), eq(latestMessage.seq, 0)))
    .orderBy(desc(latestMessage.createdAt), desc(latestMessage.id))
    .limit(1);

  const latestVisibleMessages = db
    .select({
      id: sql<string>`lower(hex(randomblob(16)))`.as("id"),
      userId: sql<string>`${botId}`.as("user_id"),
      channelId: message.channelId,
      lastReadAt: message.createdAt,
      lastReadMessageId: message.id,
      lastReadSeq: message.seq,
      revision: sql<number>`0`.as("revision"),
    })
    .from(channel)
    .innerJoin(message, eq(message.id, sql<string>`COALESCE((${latestSequencedId}), (${latestLegacyId}))`))
    .where(
      and(
        exists(ownerScopedBotIds(db, botId, ownerId, false)),
        or(inArray(channel.serverId, serverIds), inArray(channel.id, accessChannelIds)),
        or(notInArray(channel.type, participantTypes), inArray(channel.id, notifyChannelIds)),
        channelReadableSql(botId, {
          id: channel.id, type: channel.type,
          serverId: channel.serverId, parentChannelId: channel.parentChannelId,
        }),
        or(ne(channel.type, "dm"), dmPeerReadableSql(db, botId, channel.id)),
      ),
    );

  return db
    .insert(communityReadState)
    .select(latestVisibleMessages)
    .onConflictDoUpdate({
      target: [communityReadState.userId, communityReadState.channelId],
      set: {
        lastReadAt: sql`excluded.last_read_at`,
        lastReadMessageId: sql`excluded.last_read_message_id`,
        lastReadSeq: sql`excluded.last_read_seq`,
      },
      setWhere: sql`${communityReadState.lastReadSeq} < excluded.last_read_seq`,
    });
}

function activationReadStateRevisionBuilder(
  db: Database,
  botId: string,
  ownerId: string,
) {
  const selected = db
    .select({
      userId: sql<string>`${botId}`.as("user_id"),
      revision: sql<number>`1`.as("revision"),
      fullSyncRevision: sql<number>`0`.as("full_sync_revision"),
    })
    .from(user)
    .where(
      and(
        eq(user.id, botId),
        sql`+${user.ownerUserId} = ${ownerId}`,
        eq(user.isBot, true),
        isNull(user.deletedAt),
        exists(ownerScopedBotIds(db, botId, ownerId, false)),
      ),
    )
    .limit(1);
  return db
    .insert(communityReadStateRevision)
    .select(selected)
    .onConflictDoUpdate({
      target: communityReadStateRevision.userId,
      set: { revision: sql`${communityReadStateRevision.revision} + 1` },
    });
}

export type BotActivationMutationResult =
  | { state: "not_found" }
  | { state: "capacity"; capacity: BotCapacitySummary }
  | {
      state: "unchanged" | "updated";
      bot: NonNullable<Awaited<ReturnType<typeof getBotOwnedBy>>>;
    };

export async function setBotActive(
  db: Database,
  botId: string,
  ownerId: string,
  active: boolean,
): Promise<BotActivationMutationResult> {
  const before = await getBotOwnedBy(db, botId, ownerId);
  if (!before || !before.machineId || !before.runtime) return { state: "not_found" };
  if (before.isActive === active) return { state: "unchanged", bot: before };

  if (!active) {
    // Keep the ownership predicate inside the mutation statement so a raced or
    // cross-owner request cannot deactivate anything. This is a fixed-bind
    // subquery, not a caller-sized `IN (...)` list.
    const ownerScopedActiveIds = db
      .select({ id: user.id })
      .from(user)
      .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
      .where(
        and(
          eq(user.id, botId),
          sql`+${user.ownerUserId} = ${ownerId}`,
          eq(user.isBot, true),
          isNull(user.deletedAt),
          eq(communityBotBinding.isActive, true),
        ),
      );
    const updated = await db
      .update(communityBotBinding)
      .set({ isActive: false })
      .where(inArray(communityBotBinding.userId, ownerScopedActiveIds))
      .returning({ botId: communityBotBinding.userId });
    if (updated.length === 0) {
      const raced = await getBotOwnedBy(db, botId, ownerId);
      return raced ? { state: "unchanged", bot: raced } : { state: "not_found" };
    }
    return { state: "updated", bot: { ...before, isActive: false } };
  }

  let capacity = await getBotCapacitySummary(db, ownerId);
  if (capacity.activeCount >= capacity.limit) return { state: "capacity", capacity };

  const cursorCatchup = activationCursorCatchupBuilder(db, botId, ownerId);
  const revision = activationReadStateRevisionBuilder(db, botId, ownerId);
  // Repeat the owner-scoped state check in the final UPDATE. The preflight and
  // cursor statements are not authorization; this subquery is the mutation's
  // race-safe ownership boundary.
  const ownerScopedInactiveIds = db
    .select({ id: user.id })
    .from(user)
    .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(
      and(
        eq(user.id, botId),
        sql`+${user.ownerUserId} = ${ownerId}`,
        eq(user.isBot, true),
        isNull(user.deletedAt),
        eq(communityBotBinding.isActive, false),
      ),
    );
  const activate = db
    .update(communityBotBinding)
    .set({ isActive: true })
    .where(inArray(communityBotBinding.userId, ownerScopedInactiveIds))
    .returning({ botId: communityBotBinding.userId });
  try {
    const results = await db.batch([cursorCatchup, revision, activate] as any) as unknown as [
      unknown,
      unknown,
      Array<{ botId: string }>,
    ];
    if (results[2].length === 0) {
      const raced = await getBotOwnedBy(db, botId, ownerId);
      return raced ? { state: "unchanged", bot: raced } : { state: "not_found" };
    }
  } catch (error) {
    if (!isBotEntitlementLimitError(error)) throw error;
    capacity = await getBotCapacitySummary(db, ownerId);
    return { state: "capacity", capacity };
  }
  return { state: "updated", bot: { ...before, isActive: true } };
}

/**
 * Combined lookup: bot's machine binding + owner userId. Used by ws-do's audit
 * event handler to (a) verify the frame originates from the machine that owns
 * the bot, and (b) address the owner-only fan-out.
 * Returns null if the bot is unknown, soft-deleted, or unbound.
 */
export async function getBotBindingWithOwner(
  db: Database,
  botId: string
): Promise<{ machineId: string; runtime: string; ownerUserId: string; name: string; discriminator: string; isActive: boolean } | null> {
  const rows = await db
    .select({
      machineId: communityBotBinding.machineId,
      runtime: communityBotBinding.runtime,
      ownerUserId: user.ownerUserId,

      name: user.name,
      discriminator: user.discriminator,
      isActive: communityBotBinding.isActive,
    })
    .from(user)
    .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(
      and(
        eq(user.id, botId),
        eq(user.isBot, true),
        isNull(user.deletedAt),
      )
    )
    .limit(1);
  const r = rows[0];
  if (!r || !r.ownerUserId) return null;
  return {
    machineId: r.machineId,
    runtime: r.runtime,
    ownerUserId: r.ownerUserId,
    name: r.name,
    discriminator: r.discriminator,
    isActive: r.isActive,
  };
}

/**
 * Wake-dispatch candidate filter — one D1 hit. Given a message's `recipients`
 * (all fanout recipients, human + bot) and the `channelId` it landed in,
 * returns only the bots among them that are (a) live (`!deletedAt`), (b) bound
 * to a machine, and (c) actually behind `newSeq` per their own `lastReadSeq`
 * for that channel (`NULL` read-state row counts as "never read", i.e.
 * behind). A bot that's already caught up (e.g. it just authored `newSeq`
 * itself, or acked out-of-band) is filtered out here so the producer never
 * enqueues a wasted wake.
 */
type WakeCandidate = {
  botUserId: string;
  name: string | null;
  discriminator: string;
  ownerUserId: string | null;
  instruction: string;
  machineId: string;
  runtime: string;
  modelName: string | null;
  reasoningEffort: ReasoningEffort | null;
  runtimeConfigRevision: number;
};

export async function findWakeCandidates(
  db: Database,
  opts: {
    recipients: string[];
    channelId: string;
    newSeq: number;
  }
): Promise<WakeCandidate[]> {
  const uniqueRecipients = [...new Set(opts.recipients.filter((id) => id.length > 0))];
  if (uniqueRecipients.length === 0) return [];
  const scopeCond = eq(communityReadState.channelId, opts.channelId);

  const rows = await db
    .select({
      botUserId: user.id,
      name: user.name,
      discriminator: user.discriminator,
      ownerUserId: user.ownerUserId,
      isBot: user.isBot,
      deletedAt: user.deletedAt,
      instruction: communityUserProfile.aboutMe,
      machineId: communityBotBinding.machineId,
      runtime: communityBotBinding.runtime,
      modelName: communityBotBinding.modelName,
      reasoningEffort: communityBotBinding.reasoningEffort,
      runtimeConfigRevision: communityBotBinding.runtimeConfigRevision,
      lastReadSeq: communityReadState.lastReadSeq,
    })
    .from(communityBotBinding)
    .innerJoin(user, eq(user.id, communityBotBinding.userId))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, communityBotBinding.userId))
    .leftJoin(communityReadState, and(eq(communityReadState.userId, communityBotBinding.userId), scopeCond))
    .where(
      and(
        inArray(communityBotBinding.userId, jsonTextSet(db, uniqueRecipients)),
        eq(communityBotBinding.isActive, true),
      )
    );

  return rows
    .filter((r) => r.isBot && r.deletedAt === null && (r.lastReadSeq ?? 0) < opts.newSeq)
    .map((r) => ({
      botUserId: r.botUserId,
      name: r.name,
      discriminator: r.discriminator,
      ownerUserId: r.ownerUserId ?? null,
      instruction: r.instruction ?? "",
      machineId: r.machineId,
      runtime: r.runtime,
      modelName: r.modelName ?? null,
      reasoningEffort: r.reasoningEffort ?? null,
      runtimeConfigRevision: r.runtimeConfigRevision ?? 0,
    }));
}

/**
 * Discriminated bot-state lookup for the unread-wake rebuild path
 * (`buildUnreadWakeCommand`). A single D1 hit that distinguishes exactly why
 * a bot isn't wake-able (missing / soft-deleted / no machine binding) from
 * the happy path — the caller `ack()`s the queue item for every non-`ready`
 * state, never `retry()`s a permanent miss.
 */
export type BotWakeContext =
  | { state: "bot_missing" }
  | { state: "bot_deleted" }
  | { state: "bot_unbound" }
  | { state: "bot_inactive" }
  | {
      state: "ready";
      botUserId: string;
      name: string;
      discriminator: string;
      machineId: string;
      runtime: string;
      modelName: string | null;
      reasoningEffort: ReasoningEffort | null;
      runtimeConfigRevision: number;
      ownerUserId: string | null;
    };

export async function getBotWakeContext(db: Database, botUserId: string): Promise<BotWakeContext> {
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      isBot: user.isBot,
      deletedAt: user.deletedAt,
      ownerUserId: user.ownerUserId,
      machineId: communityBotBinding.machineId,
      runtime: communityBotBinding.runtime,
      modelName: communityBotBinding.modelName,
      reasoningEffort: communityBotBinding.reasoningEffort,
      runtimeConfigRevision: communityBotBinding.runtimeConfigRevision,
      isActive: communityBotBinding.isActive,
    })
    .from(user)
    .leftJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(eq(user.id, botUserId))
    .limit(1);
  const r = rows[0];
  if (!r || !r.isBot) return { state: "bot_missing" };
  if (r.deletedAt) return { state: "bot_deleted" };
  if (!r.machineId || !r.runtime) return { state: "bot_unbound" };
  if (!r.isActive) return { state: "bot_inactive" };
  return {
    state: "ready",
    botUserId: r.id,
    name: r.name,
    discriminator: r.discriminator,
    machineId: r.machineId,
    runtime: r.runtime,
    modelName: r.modelName ?? null,
    reasoningEffort: r.reasoningEffort ?? null,
    runtimeConfigRevision: r.runtimeConfigRevision ?? 0,
    ownerUserId: r.ownerUserId,
  };
}

export async function listBotsForMachine(
  db: Database,
  machineId: string,
  options: { includeInactive?: boolean } = {}
): Promise<
  Array<{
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
  }>
> {
  // Guard against orphaned bots: if a future flow soft-deletes an owner user
  // without cascading their bots, don't hand them to the daemon for warmup.
  const owner = aliasedTable(user, "owner");
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      description: communityUserProfile.aboutMe,
      ownerName: owner.name,
      ownerDiscriminator: owner.discriminator,
      runtime: communityBotBinding.runtime,
      modelName: communityBotBinding.modelName,
      reasoningEffort: communityBotBinding.reasoningEffort,
      runtimeConfigRevision: communityBotBinding.runtimeConfigRevision,
    })
    .from(communityBotBinding)
    .crossJoin(user)
    .innerJoin(owner, eq(owner.id, user.ownerUserId))
    .leftJoin(communityUserProfile, eq(communityUserProfile.userId, user.id))
    .where(
      and(
        eq(communityBotBinding.machineId, machineId),
        eq(user.id, communityBotBinding.userId),
        options.includeInactive ? undefined : eq(communityBotBinding.isActive, true),
        eq(user.isBot, true),
        isNull(user.deletedAt),
        isNull(owner.deletedAt)
      )
    );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    discriminator: r.discriminator,
    description: r.description ?? "",
    ownerName: r.ownerName,
    ownerDiscriminator: r.ownerDiscriminator,
    runtime: r.runtime,
    modelName: r.modelName ?? null,
    reasoningEffort: r.reasoningEffort ?? null,
    runtimeConfigRevision: r.runtimeConfigRevision ?? 0,
  }));
}

export async function listBotServerMemberships(
  db: Database,
  botId: string,
  ownerId: string
): Promise<string[]> {
  const rows = await db
    .select({ serverId: communityServerMember.serverId })
    .from(communityServerMember)
    .innerJoin(user, eq(user.id, communityServerMember.userId))
    .where(
      and(
        eq(communityServerMember.userId, botId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true)
      )
    );
  return rows.map((r) => r.serverId);
}

export async function listBotChannelFollowTargets(
  db: Database,
  botId: string,
  ownerId: string,
): Promise<Array<{ channelId: string; serverId: string | null }>> {
  return db
    .select({
      channelId: communityBotChannelFollow.channelId,
      serverId: communityBotChannelFollow.serverId,
    })
    .from(communityBotChannelFollow)
    .innerJoin(user, eq(user.id, communityBotChannelFollow.botId))
    .where(
      and(
        eq(communityBotChannelFollow.botId, botId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true),
      ),
    );
}

export async function listBotsBoundToMachine(
  db: Database,
  machineId: string,
  ownerId: string
): Promise<Array<{ id: string; name: string }>> {
  return db
    .select({ id: user.id, name: user.name })
    .from(user)
    .innerJoin(communityBotBinding, eq(communityBotBinding.userId, user.id))
    .where(
      and(
        eq(communityBotBinding.machineId, machineId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true),
        isNull(user.deletedAt)
      )
    );
}

export type CreateBotInput = {
  ownerId: string;
  name: string;
  description?: string;
  machineId: string;
  runtime: string;
  image?: string | null;
  modelName?: string | null;
  reasoningEffort?: ReasoningEffort | null;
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
      instruction: description,
      modelName: data.modelName ?? null,
      reasoningEffort: data.reasoningEffort ?? null,
      createdAt: nowIso,
    }),
    db.insert(communityUserProfile).values({ userId: botId, aboutMe: description })
      .onConflictDoUpdate({ target: communityUserProfile.userId, set: { aboutMe: description } }),
  ];
}

export async function createBot(
  db: Database,
  data: CreateBotInput
): Promise<{ botId: string; name: string; discriminator: string; description: string; image: string | null }> {
  const botId = nanoid();
  const nowIso = new Date().toISOString();
  const description = data.description ?? "";

  const discriminator = await withUniqueDiscriminator(
    db,
    { id: botId, name: data.name },
    async (discriminator) => {

      await db.batch(buildBotCreationStatements(db, data, { botId, discriminator, nowIso }) as never);
      return discriminator;
    }
  );

  return {
    botId,
    name: data.name,
    discriminator,
    description,
    image: data.image ?? null,
  };
}

export async function updateBot(
  db: Database,
  botId: string,
  ownerId: string,
  data: { name?: string; description?: string; image?: string | null }
): Promise<{
  botId: string;
  name: string;
  discriminator: string;
  description: string;
  image: string | null;
  avatarVersion: number;
  previousImage: string | null;
  previousAvatarObjectKey: string | null;
} | null> {
  const imageUpdating = data.image !== undefined;
  const set: {
    name?: string;
    image?: string | null;
    avatarVersion?: SQL<number>;
    avatarObjectKey?: null;
    updatedAt: string;
  } = {
    updatedAt: new Date().toISOString(),
  };
  if (data.name !== undefined) set.name = data.name;
  if (imageUpdating) {
    set.image = data.image;
    set.avatarVersion = sql<number>`${user.avatarVersion} + 1`;
    set.avatarObjectKey = null;
  }

  const beforeAvatarQuery = imageUpdating
    ? db
        .select({
          image: user.image,
          avatarObjectKey: user.avatarObjectKey,
        })
        .from(user)
        .where(
          and(
            eq(user.id, botId),
            sql`+${user.ownerUserId} = ${ownerId}`,
            eq(user.isBot, true),
            isNull(user.deletedAt)
          )
        )
        .limit(1)
    : null;

  let rows: Array<{ id: string; name: string; discriminator: string; image: string | null; avatarVersion: number }>;
  let previousImage: string | null = null;
  let previousAvatarObjectKey: string | null = null;
  if (data.description !== undefined) {
    const ownerScopedIds = db
      .select({ id: user.id })
      .from(user)
      .where(
        and(
          eq(user.id, botId),
          eq(user.ownerUserId, ownerId),
          eq(user.isBot, true),
          isNull(user.deletedAt)
        )
      );
    const ownerScopedBindingIds = db
      .select({ id: communityBotBinding.userId })
      .from(communityBotBinding)
      .where(inArray(communityBotBinding.userId, ownerScopedIds));
    const s1 = db
      .update(communityBotBinding)
      .set({ instruction: data.description })
      .where(inArray(communityBotBinding.userId, ownerScopedIds))
      .returning({ userId: communityBotBinding.userId });
    const s2 = db
      .update(user)
      .set(set)
      .where(
        and(
          eq(user.id, botId),
          eq(user.ownerUserId, ownerId),
          eq(user.isBot, true),
          isNull(user.deletedAt),
          inArray(user.id, ownerScopedBindingIds)
        )
      )
      .returning({
        id: user.id,
        name: user.name,
        discriminator: user.discriminator,
        image: user.image,
        avatarVersion: user.avatarVersion,
      });
    const profileUpsertSource = db
      .select({
        userId: communityBotBinding.userId,
        aboutMe: sql<string>`${data.description}`.as("about_me"),
        bannerColor: sql<string | null>`NULL`.as("banner_color"),
        statusEmoji: sql<string | null>`NULL`.as("status_emoji"),
        statusText: sql<string>`''`.as("status_text"),
      })
      .from(communityBotBinding)
      .where(inArray(communityBotBinding.userId, ownerScopedIds));
    const s3 = db
      .insert(communityUserProfile)
      .select(profileUpsertSource)
      .onConflictDoUpdate({
        target: communityUserProfile.userId,
        set: { aboutMe: sql`excluded.about_me` },
      });
    const statements = beforeAvatarQuery ? [beforeAvatarQuery, s1, s2, s3] : [s1, s2, s3];
    const results = (await db.batch(statements as any)) as any[];
    const offset = beforeAvatarQuery ? 1 : 0;
    const beforeRow = beforeAvatarQuery && Array.isArray(results?.[0])
      ? (results[0][0] as { image: string | null; avatarObjectKey: string | null } | undefined)
      : undefined;
    previousImage = beforeRow?.image ?? null;
    previousAvatarObjectKey = beforeRow?.avatarObjectKey ?? null;
    const bindingRows = Array.isArray(results?.[offset]) ? results[offset] : [];
    rows = Array.isArray(results?.[offset + 1]) ? results[offset + 1] : [];
    if (bindingRows.length === 0) rows = [];
  } else if (beforeAvatarQuery) {
    const updateUser = db
      .update(user)
      .set(set)
      .where(
        and(
          eq(user.id, botId),
          eq(user.ownerUserId, ownerId),
          eq(user.isBot, true),
          isNull(user.deletedAt)
        )
      )
      .returning({
        id: user.id,
        name: user.name,
        discriminator: user.discriminator,
        image: user.image,
        avatarVersion: user.avatarVersion,
      });
    const results = (await db.batch([beforeAvatarQuery, updateUser] as any)) as any[];
    const beforeRow = Array.isArray(results?.[0])
      ? (results[0][0] as { image: string | null; avatarObjectKey: string | null } | undefined)
      : undefined;
    previousImage = beforeRow?.image ?? null;
    previousAvatarObjectKey = beforeRow?.avatarObjectKey ?? null;
    rows = Array.isArray(results?.[1]) ? results[1] : [];
  } else {
    rows = await db
      .update(user)
      .set(set)
      .where(
        and(
          eq(user.id, botId),
          eq(user.ownerUserId, ownerId),
          eq(user.isBot, true),
          isNull(user.deletedAt)
        )
      )
      .returning({
        id: user.id,
        name: user.name,
        discriminator: user.discriminator,
        image: user.image,
        avatarVersion: user.avatarVersion,
      });
  }

  if (rows.length === 0) return null;

  let description = data.description ?? "";
  if (data.description === undefined) {
    const profileRows = await db
      .select({ aboutMe: communityUserProfile.aboutMe })
      .from(communityUserProfile)
      .where(eq(communityUserProfile.userId, botId))
      .limit(1);
    description = profileRows[0]?.aboutMe ?? "";
  }

  return {
    botId: rows[0]!.id,
    name: rows[0]!.name,
    discriminator: rows[0]!.discriminator,
    description,
    image: rows[0]!.image,
    avatarVersion: rows[0]!.avatarVersion,
    previousImage,
    previousAvatarObjectKey,
  };
}

export async function updateBotRuntimeConfig(
  db: Database,
  botId: string,
  ownerId: string,
  desired: {
    runtime: string;
    modelName: string | null;
    reasoningEffort: ReasoningEffort | null;
  },
): Promise<{ runtimeConfigRevision: number } | null> {
  const ownerScopedIds = db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.id, botId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true),
        isNull(user.deletedAt),
      ),
    );
  const rows = await db
    .update(communityBotBinding)
    .set({
      runtime: desired.runtime,
      modelObservation: sql`CASE WHEN ${communityBotBinding.runtime} <> ${desired.runtime} THEN NULL ELSE ${communityBotBinding.modelObservation} END`,
      modelName: desired.modelName,
      reasoningEffort: desired.reasoningEffort,
      runtimeConfigRevision: sql`${communityBotBinding.runtimeConfigRevision} + 1`,
    })
    .where(inArray(communityBotBinding.userId, ownerScopedIds))
    .returning({ runtimeConfigRevision: communityBotBinding.runtimeConfigRevision });
  return rows[0] ?? null;
}

/**
 * Record a context refresh on a bot: stamp `lastRefreshContextAt`. Called at —
 * and ONLY at — the audit chokepoints that record a context refresh: `nap`,
 * `session_reset`, and `provider_changed`. Keeping this the single write
 * point is what makes the field a monotonic historical fact that never drifts
 * from the audit log or the live FSM. Scoped to `isBot=true` and not
 * soft-deleted; the caller has already authorized the action (runner-key for
 * nap, owner for reset/switch), so no ownerUserId predicate here. `now` is injected so
 * callers pass the same instant they wrote the audit row.
 */
export async function touchBotRefreshContext(
  db: Database,
  botId: string,
  now: string
): Promise<void> {
  await db
    .update(user)
    .set({ lastRefreshContextAt: now })
    .where(and(eq(user.id, botId), eq(user.isBot, true), isNull(user.deletedAt)));
}

/**
 * Batchable Awake stamp for a reliable audit insert. The exact audit row must
 * exist with the same validated completion timestamp, so a duplicate event-id
 * retry cannot move Awake or create an audit/timestamp split. The monotonic
 * predicate also prevents a delayed reset from overwriting a newer wake/reset.
 */
export function touchBotRefreshContextForAuditEventStatement(
  db: Database,
  botId: string,
  eventId: string,
  createdAt: string,
) {
  const exactInsertedEvent = db
    .select({ id: communityBotActivityEvent.id })
    .from(communityBotActivityEvent)
    .where(and(
      eq(communityBotActivityEvent.id, eventId),
      eq(communityBotActivityEvent.botId, botId),
      eq(communityBotActivityEvent.createdAt, createdAt),
    ));
  return db
    .update(user)
    .set({ lastRefreshContextAt: createdAt })
    .where(and(
      eq(user.id, botId),
      eq(user.isBot, true),
      isNull(user.deletedAt),
      or(isNull(user.lastRefreshContextAt), lt(user.lastRefreshContextAt, createdAt)),
      exists(exactInsertedEvent),
    ));
}

/**
 * Soft-delete a bot atomically:
 *   1. UPDATE `user` set deletedAt (scoped by ownerUserId + isBot).
 *   2. DELETE `community_server_member` rows (scoped by ownerUserId subquery).
 *   3. UPDATE `community_agent_runner_key` set revokedAt (scoped by ownerUserId subquery).
 *   4. DELETE `community_bot_binding` (scoped by ownerUserId subquery).
 *
 * Every statement carries the `ownerUserId` predicate via subquery — see
 * §Ownership scoping invariant. Returns true iff step 1 changed a row.
 */
export async function softDeleteBot(
  db: Database,
  botId: string,
  ownerId: string
): Promise<boolean> {
  const nowIso = new Date().toISOString();

  // Ownership-scoping subquery — used by every statement so a cross-owner
  // botId is a no-op across the whole batch.
  const ownerScopedIds = db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.id, botId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true)
      )
    );

  // Use RETURNING on the primary UPDATE so we can portably detect whether the
  // soft-delete landed — driver-specific `meta.changes` shapes differ between
  // D1 (`.meta.changes`), the libsql/sqlite test driver (rows[]), and future
  // shims, and mis-reads can flip a real success into a 404.
  const s1 = db
    .update(user)
    .set({ deletedAt: nowIso, updatedAt: nowIso })
    .where(
      and(
        eq(user.id, botId),
        eq(user.ownerUserId, ownerId),
        eq(user.isBot, true),
        isNull(user.deletedAt)
      )
    )
    .returning({ id: user.id });
  const s2 = db
    .delete(communityServerMember)
    .where(inArray(communityServerMember.userId, ownerScopedIds));
  const s3 = db
    .update(communityAgentRunnerKey)
    .set({ revokedAt: nowIso })
    .where(
      and(
        eq(communityAgentRunnerKey.userId, ownerId),
        inArray(communityAgentRunnerKey.agentId, ownerScopedIds),
        isNull(communityAgentRunnerKey.revokedAt)
      )
    );
  const s4 = db
    .delete(communityBotBinding)
    .where(inArray(communityBotBinding.userId, ownerScopedIds));
  const s5 = db
    .delete(communityBotChannelFollow)
    .where(inArray(communityBotChannelFollow.botId, ownerScopedIds));

  const results = (await db.batch([s1, s2, s3, s4, s5] as any)) as any[];
  // With RETURNING, statement 1 returns an array of matched rows. Zero rows
  // means the predicate didn't match (cross-owner or already-tombstoned).
  const firstRows = Array.isArray(results?.[0]) ? results[0] : [];
  return firstRows.length > 0;
}

/**
 * Verify a machine belongs to `ownerId` — used by /api/community/bots create
 * to gate machine ownership + look up available runtimes.
 */
export async function getMachineForOwner(
  db: Database,
  machineId: string,
  ownerId: string
): Promise<{
  id: string;
  displayName: string;
  status: string;
  availableRuntimes: CommunityMachineRuntime[];
} | null> {
  const rows = await db
    .select({
      id: communityMachine.id,
      displayName: communityMachine.displayName,
      status: communityMachine.status,
      availableRuntimes: communityMachine.availableRuntimes,
    })
    .from(communityMachine)
    .where(and(eq(communityMachine.id, machineId), eq(communityMachine.userId, ownerId)))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  // Normalize: legacy rows store `string[]`, current rows store
  // `{id, version?, status?, lastError?, lastErrorAt?}[]`. Drop empty ids so
  // the route's `.includes()` / `.find()` checks can't be fooled by `""`.
  return { id: r.id, displayName: r.displayName, status: r.status, availableRuntimes: normalizeMachineRuntimes(r.availableRuntimes ?? []) };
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
