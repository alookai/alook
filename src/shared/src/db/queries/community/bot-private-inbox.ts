import { and, asc, desc, eq, inArray, ne, sql, type SQLWrapper } from "drizzle-orm"
import type { BatchItem } from "drizzle-orm/batch"
import { nanoid } from "nanoid"
import type { Database } from "../.."
import { runBatchDynamic } from "../../batch"
import { chunk, maxRowsPerInsert } from "../chunk"
import { communityBotPrivateInbox } from "../../community-bot-private-inbox-schema"
import { communityScheduleEvent } from "../../community-schedule-schema"
import type {
  BotPrivateInboxDirection,
  BotPrivateInboxSourceKind,
  BotPrivateInboxStatus,
} from "../../../community/bot-private-inbox"

export interface StoredBotPrivateInboxEvent {
  id: string
  ownerUserId: string
  botUserId: string
  sourceKind: BotPrivateInboxSourceKind
  sourceId: string
  sourceRefId: string | null
  dedupeKey: string | null
  direction: BotPrivateInboxDirection
  senderId: string | null
  senderLabel: string | null
  chatLabel: string | null
  eventType: string
  summary: string
  promptText: string
  status: BotPrivateInboxStatus
  lastError: string | null
  createdAtMs: number
  dispatchedAtMs: number | null
}

export interface StoredBotPrivateInboxSummary {
  id: string
  sourceId: string
  direction: BotPrivateInboxDirection
  senderId: string | null
  senderLabel: string | null
  chatLabel: string | null
  eventType: string
  summary: string
  status: BotPrivateInboxStatus
  lastError: string | null
  createdAtMs: number
}

function mapLatestInboxSummary(row: LatestInboxSummaryRow): StoredBotPrivateInboxSummary {
  return {
    id: row.id,
    sourceId: row.sourceId,
    direction: row.direction ?? "inbound",
    senderId: row.senderId ?? null,
    senderLabel: row.senderLabel ?? null,
    chatLabel: row.chatLabel ?? null,
    eventType: row.eventType,
    summary: row.summary,
    status: row.status,
    lastError: row.lastError ?? null,
    createdAtMs: row.createdAtMs,
  }
}

function mapInboxRow(row: typeof communityBotPrivateInbox.$inferSelect): StoredBotPrivateInboxEvent {
  return {
    ...mapLatestInboxSummary(row),
    ownerUserId: row.ownerUserId,
    botUserId: row.botUserId,
    sourceKind: row.sourceKind,
    sourceRefId: row.sourceRefId ?? null,
    dedupeKey: row.dedupeKey ?? null,
    promptText: row.promptText,
    dispatchedAtMs: row.dispatchedAtMs ?? null,
  }
}

export function buildPrivateInboxInsertRow(input: {
  id?: string
  ownerUserId: string
  botUserId: string
  sourceKind: BotPrivateInboxSourceKind
  sourceId: string
  sourceRefId?: string | null
  dedupeKey?: string | null
  direction?: BotPrivateInboxDirection
  senderId?: string | null
  senderLabel?: string | null
  chatLabel?: string | null
  eventType: string
  summary: string
  promptText: string
  status: BotPrivateInboxStatus
  lastError?: string | null
  nowMs?: number
}): StoredBotPrivateInboxEvent {
  const nowMs = input.nowMs ?? Date.now()
  return {
    id: input.id ?? `bpi_${nanoid(16)}`,
    ownerUserId: input.ownerUserId,
    botUserId: input.botUserId,
    sourceKind: input.sourceKind,
    sourceId: input.sourceId,
    sourceRefId: input.sourceRefId?.trim() || null,
    dedupeKey: input.dedupeKey?.trim() || null,
    direction: input.direction ?? "inbound",
    senderId: input.senderId?.trim() || null,
    senderLabel: input.senderLabel?.trim() || null,
    chatLabel: input.chatLabel?.trim() || null,
    eventType: input.eventType,
    summary: input.summary,
    promptText: input.promptText,
    status: input.status,
    lastError: input.lastError ?? null,
    createdAtMs: nowMs,
    dispatchedAtMs: input.status === "dispatched" ? nowMs : null,
  }
}

export const MAX_PENDING_ROWS_PER_BOT = 500

export async function getPrivateInboxEventByDedupeKey(
  db: Database,
  sourceKind: BotPrivateInboxSourceKind,
  sourceId: string,
  dedupeKey: string,
): Promise<StoredBotPrivateInboxEvent | null> {
  const normalizedKey = dedupeKey.trim()
  if (!normalizedKey) return null
  const existing = await db
    .select()
    .from(communityBotPrivateInbox)
    .where(
      and(
        eq(communityBotPrivateInbox.sourceKind, sourceKind),
        eq(communityBotPrivateInbox.sourceId, sourceId),
        eq(communityBotPrivateInbox.dedupeKey, normalizedKey),
      ),
    )
    .limit(1)
  return existing[0] ? mapInboxRow(existing[0]) : null
}

export async function enqueuePrivateInboxEvent(
  db: Database,
  input: Parameters<typeof buildPrivateInboxInsertRow>[0] & { retentionLimit?: number },
): Promise<{ inserted: boolean; event: StoredBotPrivateInboxEvent }> {
  const rowValues = buildPrivateInboxInsertRow(input)
  const insertStmt = db
    .insert(communityBotPrivateInbox)
    .values(rowValues)
    .onConflictDoNothing()
    .returning()

  const retentionLimit =
    input.retentionLimit && input.retentionLimit > 0 ? Math.floor(input.retentionLimit) : 0
  const pruneStatements: BatchItem<"sqlite">[] = []
  if (input.status === "pending" && retentionLimit > 0) {
    // Bound offline pending rows per bot via idx_community_bot_private_inbox_bot_pending
    // while keeping pending deliveries isolated from the 50-row noise/terminal caps.
    pruneStatements.push(
      db.delete(communityBotPrivateInbox).where(
        and(
          eq(
            communityBotPrivateInbox.botUserId,
            sql<string>`CASE WHEN EXISTS (
              SELECT 1 FROM community_bot_private_inbox WHERE id = ${rowValues.id}
            ) THEN ${input.botUserId} ELSE NULL END`,
          ),
          sql`${communityBotPrivateInbox.status} = 'pending'`,
          sql`${communityBotPrivateInbox.id} NOT IN (
            SELECT id FROM community_bot_private_inbox
            WHERE bot_user_id = ${input.botUserId}
              AND status = 'pending'
            ORDER BY created_at_ms DESC
            LIMIT ${MAX_PENDING_ROWS_PER_BOT}
          )`,
        ),
      ),
    )
  }
  if (retentionLimit > 0) {
    const isNoiseAuditStatus = input.status === "blocked" || input.status === "ignored"
    // Never prune pending rows here, and isolate blocked/ignored audit rows
    // from dispatched/failed dedupe rows so external noise cannot evict replay keys.
    pruneStatements.push(
      db.delete(communityBotPrivateInbox).where(
        and(
          eq(
            communityBotPrivateInbox.sourceKind,
            sql<BotPrivateInboxSourceKind>`CASE WHEN EXISTS (SELECT 1 FROM community_bot_private_inbox WHERE id = ${rowValues.id}) THEN ${input.sourceKind} ELSE NULL END`,
          ),
          eq(communityBotPrivateInbox.sourceId, input.sourceId),
          ne(communityBotPrivateInbox.status, "pending"),
          isNoiseAuditStatus
            ? sql`${communityBotPrivateInbox.status} IN ('blocked', 'ignored')`
            : sql`${communityBotPrivateInbox.status} NOT IN ('pending', 'blocked', 'ignored')`,
          isNoiseAuditStatus
            ? sql`${communityBotPrivateInbox.id} NOT IN (
                SELECT id FROM community_bot_private_inbox
                WHERE source_kind = ${input.sourceKind}
                  AND source_id = ${input.sourceId}
                  AND status IN ('blocked', 'ignored')
                ORDER BY created_at_ms DESC, id DESC
                LIMIT ${retentionLimit}
              )`
            : sql`${communityBotPrivateInbox.id} NOT IN (
                SELECT id FROM community_bot_private_inbox
                WHERE source_kind = ${input.sourceKind}
                  AND source_id = ${input.sourceId}
                  AND status NOT IN ('pending', 'blocked', 'ignored')
                ORDER BY created_at_ms DESC, id DESC
                LIMIT ${retentionLimit}
              )`,
        ),
      ),
    )
  }

  let insertedRows: Array<typeof communityBotPrivateInbox.$inferSelect>
  if (pruneStatements.length > 0) {
    const [firstResult] = await runBatchDynamic(db, [insertStmt, ...pruneStatements])
    insertedRows = firstResult as Array<typeof communityBotPrivateInbox.$inferSelect>
  } else {
    insertedRows = await insertStmt
  }

  if (insertedRows[0]) {
    return { inserted: true, event: mapInboxRow(insertedRows[0]) }
  }

  if (rowValues.dedupeKey !== null) {
    const existing = await getPrivateInboxEventByDedupeKey(
      db,
      input.sourceKind,
      input.sourceId,
      rowValues.dedupeKey,
    )
    if (existing) {
      return { inserted: false, event: existing }
    }
  }

  return { inserted: false, event: rowValues }
}

export async function backfillSchedulePrivateInboxEventsBatch(
  db: Database,
  runs: ReadonlyArray<{
    ownerUserId: string
    botUserId: string
    eventId: string
    id: string
    scheduledAtMs: number
    titleSnapshot: string
    createdAtMs: number
  }>,
): Promise<void> {
  if (runs.length === 0) return
  const statements = chunk([...runs], maxRowsPerInsert(18)).map((batch) =>
    db
      .insert(communityBotPrivateInbox)
      .values(
        batch.map((run) =>
          buildPrivateInboxInsertRow({
            ownerUserId: run.ownerUserId,
            botUserId: run.botUserId,
            sourceKind: "schedule",
            sourceId: run.eventId,
            sourceRefId: run.id,
            dedupeKey: String(run.scheduledAtMs),
            eventType: "schedule.triggered",
            summary: run.titleSnapshot,
            promptText: "",
            status: "pending",
            nowMs: run.createdAtMs,
          }),
        ),
      )
      .onConflictDoNothing(),
  )
  await runBatchDynamic(db, statements)
}

export function buildUpdatePrivateInboxEventStatusStatement(
  db: Database,
  id: string,
  patch: {
    status: BotPrivateInboxStatus
    lastError: string | null
    dispatchedAtMs?: number | null
    summary?: string
    promptText?: string
    onlyIfStatus?: BotPrivateInboxStatus
  },
) {
  return db
    .update(communityBotPrivateInbox)
    .set({
      status: patch.status,
      lastError: patch.lastError,
      ...(patch.dispatchedAtMs !== undefined ? { dispatchedAtMs: patch.dispatchedAtMs } : {}),
      ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
      ...(patch.promptText !== undefined ? { promptText: patch.promptText } : {}),
    })
    .where(
      patch.onlyIfStatus
        ? and(
            eq(communityBotPrivateInbox.id, id),
            eq(communityBotPrivateInbox.status, patch.onlyIfStatus),
          )
        : eq(communityBotPrivateInbox.id, id),
    )
}

export async function updatePrivateInboxEventStatus(
  db: Database,
  id: string,
  patch: Parameters<typeof buildUpdatePrivateInboxEventStatusStatement>[2],
): Promise<StoredBotPrivateInboxEvent | null> {
  const rows = await buildUpdatePrivateInboxEventStatusStatement(db, id, patch).returning()
  return rows[0] ? mapInboxRow(rows[0]) : null
}

export async function deletePendingPrivateInboxEventsForSource(
  db: Database,
  sourceKind: BotPrivateInboxSourceKind,
  sourceId: string,
): Promise<void> {
  await db
    .delete(communityBotPrivateInbox)
    .where(
      and(
        eq(communityBotPrivateInbox.sourceKind, sourceKind),
        eq(communityBotPrivateInbox.sourceId, sourceId),
        eq(communityBotPrivateInbox.status, "pending"),
      ),
    )
}

export async function deletePrivateInboxEventsForSource(
  db: Database,
  sourceKind: BotPrivateInboxSourceKind,
  sourceId: string,
): Promise<void> {
  await db
    .delete(communityBotPrivateInbox)
    .where(
      and(
        eq(communityBotPrivateInbox.sourceKind, sourceKind),
        eq(communityBotPrivateInbox.sourceId, sourceId),
      ),
    )
}

export async function listPrivateInboxEventsForSource(
  db: Database,
  ownerUserId: string,
  botUserId: string,
  sourceKind: BotPrivateInboxSourceKind,
  sourceId: string,
  limit: number,
): Promise<StoredBotPrivateInboxEvent[]> {
  const rows = await db
    .select()
    .from(communityBotPrivateInbox)
    .where(
      and(
        eq(communityBotPrivateInbox.sourceKind, sourceKind),
        eq(communityBotPrivateInbox.sourceId, sourceId),
        eq(communityBotPrivateInbox.ownerUserId, ownerUserId),
        eq(communityBotPrivateInbox.botUserId, botUserId),
      ),
    )
    .orderBy(desc(communityBotPrivateInbox.createdAtMs), desc(communityBotPrivateInbox.id))
    .limit(limit)
  return rows.map(mapInboxRow)
}

function buildLatestPrivateInboxEventQuery(
  db: Database,
  sourceKind: BotPrivateInboxSourceKind,
  sourceId: string,
) {
  return db
    .select({
      id: communityBotPrivateInbox.id,
      sourceId: communityBotPrivateInbox.sourceId,
      direction: communityBotPrivateInbox.direction,
      senderId: communityBotPrivateInbox.senderId,
      senderLabel: communityBotPrivateInbox.senderLabel,
      chatLabel: communityBotPrivateInbox.chatLabel,
      eventType: communityBotPrivateInbox.eventType,
      summary: communityBotPrivateInbox.summary,
      status: communityBotPrivateInbox.status,
      lastError: communityBotPrivateInbox.lastError,
      createdAtMs: communityBotPrivateInbox.createdAtMs,
    })
    .from(communityBotPrivateInbox)
    .where(
      and(
        eq(communityBotPrivateInbox.sourceKind, sourceKind),
        eq(communityBotPrivateInbox.sourceId, sourceId),
      ),
    )
    .orderBy(desc(communityBotPrivateInbox.createdAtMs), desc(communityBotPrivateInbox.id))
    .limit(1)
}

type LatestInboxSummaryRow = Awaited<ReturnType<typeof buildLatestPrivateInboxEventQuery>>[number]

export async function getLatestPrivateInboxEventForSource(
  db: Database,
  sourceKind: BotPrivateInboxSourceKind,
  sourceId: string,
): Promise<StoredBotPrivateInboxSummary | null> {
  const rows = await buildLatestPrivateInboxEventQuery(db, sourceKind, sourceId)
  const row = rows[0]
  return row ? mapLatestInboxSummary(row) : null
}

export async function getLatestPrivateInboxEventsBySources(
  db: Database,
  sourceKind: BotPrivateInboxSourceKind,
  sourceIds: string[],
): Promise<Record<string, StoredBotPrivateInboxSummary>> {
  const result: Record<string, StoredBotPrivateInboxSummary> = {}
  const uniqueIds = [...new Set(sourceIds)]
  if (uniqueIds.length === 0) return result

  // Bounded per-source LIMIT 1 lookup served by idx_community_bot_private_inbox_source_created.
  const statements: BatchItem<"sqlite">[] = uniqueIds.map((sourceId) =>
    buildLatestPrivateInboxEventQuery(db, sourceKind, sourceId),
  )
  const results = await runBatchDynamic(db, statements)
  for (const rows of results) {
    const row = (rows as LatestInboxSummaryRow[])[0]
    if (row) {
      result[row.sourceId] = mapLatestInboxSummary(row)
    }
  }
  return result
}

function buildPendingPrivateInboxEventsQuery(
  db: Database,
  botUserId: string,
  limit: number,
) {
  return db
    .select()
    .from(communityBotPrivateInbox)
    .where(
      and(
        eq(communityBotPrivateInbox.botUserId, botUserId),
        eq(communityBotPrivateInbox.status, "pending"),
      ),
    )
    .orderBy(asc(communityBotPrivateInbox.createdAtMs), asc(communityBotPrivateInbox.id))
    .limit(limit)
}

export async function listPendingPrivateInboxEventsForBot(
  db: Database,
  botUserId: string,
  limit: number,
): Promise<StoredBotPrivateInboxEvent[]> {
  const rows = await buildPendingPrivateInboxEventsQuery(db, botUserId, limit)
  return rows.map(mapInboxRow)
}

export async function listPendingPrivateInboxEventsForBots(
  db: Database,
  botUserIds: readonly string[],
  limitPerBot: number,
): Promise<Map<string, StoredBotPrivateInboxEvent[]>> {
  const uniqueBotIds = [...new Set(botUserIds.filter((id) => id.length > 0))]
  const out = new Map<string, StoredBotPrivateInboxEvent[]>()
  if (uniqueBotIds.length === 0) return out
  const statements: BatchItem<"sqlite">[] = uniqueBotIds.map((botUserId) =>
    buildPendingPrivateInboxEventsQuery(db, botUserId, limitPerBot),
  )
  const results = await runBatchDynamic(db, statements)
  for (let i = 0; i < uniqueBotIds.length; i++) {
    const rows = results[i] as Array<typeof communityBotPrivateInbox.$inferSelect>
    out.set(uniqueBotIds[i]!, rows.map(mapInboxRow))
  }
  return out
}

export async function listBotScheduleEventIds(
  db: Database,
  botId: string,
  ownerId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: communityScheduleEvent.id })
    .from(communityScheduleEvent)
    .where(
      and(
        eq(communityScheduleEvent.createdByUserId, botId),
        sql`+${communityScheduleEvent.ownerUserId} = ${ownerId}`,
      ),
    )
  return rows.map((row) => row.id)
}

export function buildSoftDeleteBotScheduleAndInboxStatements(
  db: Database,
  ownerId: string,
  ownerScopedIds: SQLWrapper,
) {
  return [
    db
      .delete(communityScheduleEvent)
      .where(
        and(
          sql`+${communityScheduleEvent.ownerUserId} = ${ownerId}`,
          inArray(communityScheduleEvent.createdByUserId, ownerScopedIds),
        ),
      ),
    db
      .delete(communityBotPrivateInbox)
      .where(
        and(
          sql`+${communityBotPrivateInbox.ownerUserId} = ${ownerId}`,
          inArray(communityBotPrivateInbox.botUserId, ownerScopedIds),
        ),
      ),
  ] as const
}
