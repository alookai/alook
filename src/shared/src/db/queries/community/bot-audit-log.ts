/**
 * Bot activity audit log — per-bot append-only event log with 500-row-per-bot
 * retention. Rows are inserted via ws-do (single writer), read from the web
 * API's owner-scoped GET route, and pruned in the same D1 batch as the insert.
 *
 * Every read filters to `user.deletedAt IS NULL` on the joined bot user row
 * so a soft-deleted bot's activity is not surfaced (see plan §Data model).
 */

import { and, desc, eq, exists, isNull, lt, or, sql } from "drizzle-orm";
import { communityBotActivityEvent } from "../../community-schema";
import { user } from "../../schema";
import type { AuditLogWakeTriggerPayload, BotAuditEventKind } from "../../../schemas";
import type { Database } from "../..";
import { runChunkedBatchDynamic } from "../../batch";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
export const AUDIT_LOG_MAX_ROWS_PER_BOT = 500;
export const AUDIT_LOG_PRUNE_INTERVAL = 50;
export const AUDIT_LOG_PRUNE_BATCH_SIZE = 100;

const botAuditPruneCounters = new Map<string, number>();

function shouldPruneBotActivityEvents(botId: string): boolean {
  const existing = botAuditPruneCounters.get(botId);
  if (existing === undefined) {
    if (botAuditPruneCounters.size > 1000) {
      botAuditPruneCounters.clear();
    }
    // Seed a random phase in [0, AUDIT_LOG_PRUNE_INTERVAL) so stateless Worker
    // cold starts and DO hibernation wakes do not fire a 501-row prune scan on
    // every first insert. Single-insert isolates prune with probability 1/N;
    // warm processes prune deterministically once every N inserts.
    const phase = Math.floor(Math.random() * AUDIT_LOG_PRUNE_INTERVAL);
    botAuditPruneCounters.set(botId, (phase + 1) % AUDIT_LOG_PRUNE_INTERVAL);
    return phase === 0;
  }
  botAuditPruneCounters.set(botId, (existing + 1) % AUDIT_LOG_PRUNE_INTERVAL);
  return existing === 0;
}

export function resetBotAuditPruneCadenceForTests(): void {
  botAuditPruneCounters.clear();
}

export type BotActivityEventRow = {
  id: string;
  botId: string;
  sessionId: string | null;
  launchId: string | null;
  kind: string;
  payload: string;
  createdAt: string;
};

export type BotActivityEventInput = {
  id?: string;
  botId: string;
  sessionId?: string | null;
  launchId?: string | null;
  kind: BotAuditEventKind;
  payload: string;
  createdAt?: string;
};

/**
 * Typed payload for a `wake_trigger` audit row (matches
 * `AuditLogWakeTriggerPayloadSchema` in schemas.ts). Frozen at wake time —
 * a subsequent rename does NOT rewrite past rows.
 */
export type WakeTriggerPayload = AuditLogWakeTriggerPayload;

/**
 * Insert (plus any companion atomic statements) in one D1 batch, then run
 * amortized retention pruning every `AUDIT_LOG_PRUNE_INTERVAL` inserts per bot
 * (or whenever `options.prune` is explicitly set). Returns the inserted row
 * (or null if the INSERT didn't land — treat as "don't broadcast").
 */
export async function insertBotActivityEventAndPrune(
  db: Database,
  data: BotActivityEventInput,
  /**
   * Extra Drizzle statements to run in the SAME atomic batch as the insert —
   * lets a caller fold a companion write (e.g. the per-day `handled`
   * activity-rollup bump on a wake_trigger) into this one round-trip instead
   * of issuing a separate hot-path write. They share the batch's all-or-nothing
   * fate. Appended AFTER insert so `results[0]` is still the insert.
   */
  extraStatements: unknown[] = [],
  options?: { prune?: boolean }
): Promise<{ id: string; createdAt: string } | null> {
  const insert = insertBotActivityEventStatement(db, data);
  const results = (await db.batch([insert, ...extraStatements] as any)) as any[];
  const insertResult = results?.[0];
  const rows: Array<{ id: string; createdAt: string }> = Array.isArray(insertResult)
    ? insertResult
    : Array.isArray(insertResult?.rows)
    ? insertResult.rows
    : [];
  const inserted = rows[0] ?? null;
  if (inserted && (options?.prune ?? shouldPruneBotActivityEvents(data.botId))) {
    await pruneBotActivityEvents(db, data.botId);
  }
  return inserted;
}

export function insertBotActivityEventStatement(
  db: Database,
  data: BotActivityEventInput
) {
  return db
    .insert(communityBotActivityEvent)
    .values({
      ...(data.id ? { id: data.id } : {}),
      botId: data.botId,
      sessionId: data.sessionId ?? null,
      launchId: data.launchId ?? null,
      kind: data.kind,
      payload: data.payload,
      ...(data.createdAt ? { createdAt: data.createdAt } : {}),
    })
    .onConflictDoNothing({ target: communityBotActivityEvent.id })
    .returning({
      id: communityBotActivityEvent.id,
      createdAt: communityBotActivityEvent.createdAt,
    });
}

function buildPruneCutoffProbeQuery(db: Database, botId: string) {
  return db
    .select({
      createdAt: communityBotActivityEvent.createdAt,
      id: communityBotActivityEvent.id,
    })
    .from(communityBotActivityEvent)
    .where(eq(communityBotActivityEvent.botId, botId))
    .orderBy(desc(communityBotActivityEvent.createdAt), desc(communityBotActivityEvent.id))
    .limit(AUDIT_LOG_MAX_ROWS_PER_BOT + 1);
}

function buildPruneDeleteStatement(
  db: Database,
  botId: string,
  cutoff: { createdAt: string; id: string },
) {
  const createdAtCol = communityBotActivityEvent.createdAt;
  const idCol = communityBotActivityEvent.id;
  return db
    .delete(communityBotActivityEvent)
    .where(
      sql`rowid IN (
        SELECT rowid FROM ${communityBotActivityEvent}
        WHERE ${eq(communityBotActivityEvent.botId, botId)}
          AND (${createdAtCol}, ${idCol}) <= (${cutoff.createdAt}, ${cutoff.id})
        ORDER BY ${createdAtCol} ASC, ${idCol} ASC
        LIMIT ${AUDIT_LOG_PRUNE_BATCH_SIZE}
      )`,
    );
}

/**
 * Batch retention pruning for 1..K bots without `OFFSET`:
 * 1. Probe the newest `maxRows + 1` keys per bot in one `db.batch()` wave
 *    using covering index `idx_bot_activity_event_bot_created`.
 * 2. Delete overflowing tails in one `db.batch()` wave via composite DESC
 *    range seeks `(created_at, id) <= (cutoff.createdAt, cutoff.id)`.
 */
export async function pruneBotActivityEventsBatch(
  db: Database,
  botIds: readonly string[],
): Promise<void> {
  const uniqueBotIds = [...new Set(botIds.filter((id) => id.length > 0))];
  if (uniqueBotIds.length === 0) return;
  const probes = (await runChunkedBatchDynamic(
    db,
    uniqueBotIds.map((botId) => buildPruneCutoffProbeQuery(db, botId)),
  )) as Array<Array<{ createdAt: string; id: string }>>;
  const deletes = uniqueBotIds.flatMap((botId, i) => {
    const cutoff = probes[i]?.[AUDIT_LOG_MAX_ROWS_PER_BOT];
    return cutoff ? [buildPruneDeleteStatement(db, botId, cutoff)] : [];
  });
  await runChunkedBatchDynamic(db, deletes);
}

export async function pruneBotActivityEvents(db: Database, botId: string): Promise<void> {
  await pruneBotActivityEventsBatch(db, [botId]);
}

/**
 * Owner-scoped event page for one live bot, newest first, with composite
 * cursor pagination on `(createdAt DESC, id DESC)`.
 *
 * Uses a bounded subquery `LEFT JOIN` so SQLite streams at most `limit` rows
 * directly from `idx_bot_activity_event_bot_created` /
 * `idx_bot_activity_event_bot_kind_created` with zero `TEMP B-TREE`, while
 * still returning one sentinel row for an authorized bot with no events and
 * `null` for a missing, deleted, human, or non-owned bot.
 */
export async function listOwnedBotActivityEvents(
  db: Database,
  opts: {
    botId: string;
    ownerUserId: string;
    beforeCreatedAt?: string;
    beforeId?: string;
    kind?: string;
    limit?: number;
  }
): Promise<BotActivityEventRow[] | null> {
  const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
  const eventConds = [eq(communityBotActivityEvent.botId, opts.botId)];
  if (opts.kind !== undefined) {
    eventConds.push(eq(communityBotActivityEvent.kind, opts.kind));
  }
  if (opts.beforeCreatedAt !== undefined && opts.beforeId !== undefined) {
    eventConds.push(
      sql`(${communityBotActivityEvent.createdAt}, ${communityBotActivityEvent.id}) < (${opts.beforeCreatedAt}, ${opts.beforeId})`
    );
  } else if (opts.beforeCreatedAt !== undefined) {
    eventConds.push(lt(communityBotActivityEvent.createdAt, opts.beforeCreatedAt));
  }

  const boundedEvents = db
    .select({
      id: communityBotActivityEvent.id,
      botId: communityBotActivityEvent.botId,
      sessionId: communityBotActivityEvent.sessionId,
      launchId: communityBotActivityEvent.launchId,
      kind: communityBotActivityEvent.kind,
      payload: communityBotActivityEvent.payload,
      createdAt: communityBotActivityEvent.createdAt,
    })
    .from(communityBotActivityEvent)
    .where(and(...eventConds))
    .orderBy(desc(communityBotActivityEvent.createdAt), desc(communityBotActivityEvent.id))
    .limit(limit)
    .as("bounded_bot_events");

  const rows = await db
    .select({
      botId: user.id,
      eventId: boundedEvents.id,
      sessionId: boundedEvents.sessionId,
      launchId: boundedEvents.launchId,
      kind: boundedEvents.kind,
      payload: boundedEvents.payload,
      createdAt: boundedEvents.createdAt,
    })
    .from(user)
    .leftJoin(boundedEvents, eq(boundedEvents.botId, user.id))
    .where(
      and(
        eq(user.id, opts.botId),
        sql`+${user.isBot} = 1`,
        sql`+${user.ownerUserId} = ${opts.ownerUserId}`,
        isNull(user.deletedAt)
      )
    );

  if (rows.length === 0) return null;

  return rows.flatMap((row) =>
    row.eventId === null
      ? []
      : [
          {
            id: row.eventId,
            botId: row.botId,
            sessionId: row.sessionId,
            launchId: row.launchId,
            kind: row.kind!,
            payload: row.payload!,
            createdAt: row.createdAt!,
          },
        ]
  );
}

export async function insertBotAuditWakeTrigger(
  db: Database,
  data: {
    botId: string;
    sessionId?: string | null;
    launchId?: string | null;
    payload: WakeTriggerPayload;
  },
  /**
   * Extra Drizzle statements to fold into the SAME atomic batch as the
   * wake_trigger insert + prune (see `insertBotActivityEventAndPrune`). The
   * wake path uses this to bump the per-day `handled` activity rollup in the
   * one round-trip that already writes the audit row, rather than a separate
   * hot-path write.
   */
  extraStatements: unknown[] = []
): Promise<{ id: string; createdAt: string } | null> {
  return insertBotActivityEventAndPrune(
    db,
    {
      botId: data.botId,
      sessionId: data.sessionId ?? null,
      launchId: data.launchId ?? null,
      kind: "wake_trigger",
      payload: JSON.stringify(data.payload),
    },
    extraStatements
  );
}

const MAX_WAKE_AUDIT_BATCH_SIZE = 50;

export async function insertBotAuditWakeTriggersBatch(
  db: Database,
  entries: ReadonlyArray<{
    botId: string;
    sessionId?: string | null;
    launchId?: string | null;
    payload: WakeTriggerPayload;
  }>,
  options?: { prune?: boolean }
): Promise<Array<{ id: string; createdAt: string } | null>> {
  if (entries.length === 0) return [];
  const insertedAll: Array<{ id: string; createdAt: string } | null> = [];
  const botsToPrune = new Set<string>();

  for (let start = 0; start < entries.length; start += MAX_WAKE_AUDIT_BATCH_SIZE) {
    const slice = entries.slice(start, start + MAX_WAKE_AUDIT_BATCH_SIZE);
    const statements = slice.map((entry) =>
      insertBotActivityEventStatement(db, {
        botId: entry.botId,
        sessionId: entry.sessionId ?? null,
        launchId: entry.launchId ?? null,
        kind: "wake_trigger",
        payload: JSON.stringify(entry.payload),
      })
    );
    const results = slice.length === 1
      ? [await statements[0]!]
      : ((await db.batch(statements as any)) as any[]);
    for (let i = 0; i < slice.length; i += 1) {
      const result = results?.[i];
      const rows: Array<{ id: string; createdAt: string }> = Array.isArray(result)
        ? result
        : Array.isArray(result?.rows)
        ? result.rows
        : [];
      const row = rows[0] ?? null;
      insertedAll.push(row);
      const botId = slice[i]!.botId;
      if (row && (options?.prune ?? shouldPruneBotActivityEvents(botId))) {
        botsToPrune.add(botId);
      }
    }
  }

  if (botsToPrune.size > 0) {
    try {
      await pruneBotActivityEventsBatch(db, [...botsToPrune]);
    } catch (err) {
      console.warn("bot_audit_prune_failed", { botIds: [...botsToPrune], err: String(err) });
    }
  }
  return insertedAll;
}

/**
 * Session-reset audit write — the owner clicked "Reset session" on a bot in
 * `/c/me/bots`. Actor is the owner (own by construction on the API route).
 * Payload is intentionally empty — the fact of the reset is the audit signal;
 * timestamp lives on the envelope. Gated on the "was the row newly-pending?"
 * transition at the API route, so a repeat-click while a reset is already
 * pending never lands a second row.
 */
export async function insertBotAuditSessionReset(
  db: Database,
  data: { botId: string; launchId: string; trigger: "single" | "reset_all" }
): Promise<{ id: string; createdAt: string } | null> {
  return insertBotActivityEventAndPrune(db, {
    botId: data.botId,
    sessionId: null,
    launchId: data.launchId,
    kind: "session_reset",
    payload: JSON.stringify({ trigger: data.trigger }),
  });
}

/**
 * Nap audit write — the agent reset ITS OWN session via `alook nap`. Actor is
 * the bot itself (self-initiated), so no `actorId`; `trigger` is the constant
 * `"nap"` so my-bots reads "slept" vs a "was reset". Written when the reborn
 * agent's `agent_session` lands (completion), NOT at dispatch — so a nap that
 * dispatches but whose cold-start fails writes no row (the DO evicts the
 * pending map entry on the failure frame instead).
 */
export async function insertBotAuditNap(
  db: Database,
  data: { botId: string; launchId: string }
): Promise<{ id: string; createdAt: string } | null> {
  return insertBotActivityEventAndPrune(db, {
    botId: data.botId,
    sessionId: null,
    launchId: data.launchId,
    kind: "nap",
    payload: JSON.stringify({ trigger: "nap" }),
  });
}

/**
 * Model-changed audit write — the owner switched a bot's LLM model in
 * `/c/me/bots`. Payload carries the full stored ids (`null` = the runtime's
 * default). Written when the switched launch's `agent_session` lands; an
 * undelivered or failed launch writes no row.
 */
export async function insertBotAuditModelChanged(
  db: Database,
  data: { botId: string; launchId: string; from: string | null; to: string | null }
): Promise<{ id: string; createdAt: string } | null> {
  return insertBotActivityEventAndPrune(db, {
    botId: data.botId,
    sessionId: null,
    launchId: data.launchId,
    kind: "model_changed",
    payload: JSON.stringify({ from: data.from, to: data.to }),
  });
}

export async function insertBotAuditProviderChanged(
  db: Database,
  data: { botId: string; launchId: string; from: string; to: string }
): Promise<{ id: string; createdAt: string } | null> {
  return insertBotActivityEventAndPrune(db, {
    botId: data.botId,
    sessionId: null,
    launchId: data.launchId,
    kind: "provider_changed",
    payload: JSON.stringify({ from: data.from, to: data.to }),
  });
}

/**
 * Record the bot's latest context-refresh boundary (`last_refresh_context_at`)
 * for nap/reset/switch/wake flows without reconstructing it from the audit log.
 */
export async function touchBotRefreshContext(
  db: Database,
  botId: string,
  now: string,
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
    .where(
      and(
        eq(communityBotActivityEvent.id, eventId),
        eq(communityBotActivityEvent.botId, botId),
        eq(communityBotActivityEvent.createdAt, createdAt),
      ),
    );
  return db
    .update(user)
    .set({ lastRefreshContextAt: createdAt })
    .where(
      and(
        eq(user.id, botId),
        eq(user.isBot, true),
        isNull(user.deletedAt),
        or(isNull(user.lastRefreshContextAt), lt(user.lastRefreshContextAt, createdAt)),
        exists(exactInsertedEvent),
      ),
    );
}
