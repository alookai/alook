import { and, asc, desc, eq, exists, gt, isNotNull, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { alias } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { runAtomicBatch, runBatchDynamic } from "../../batch";
import { communityChannel, communityMessage } from "../../community-schema";
import { communityMachine } from "../../community-machine-schema";
import { workProject, workThreadMeta, type WorkThreadMetaRow } from "../../work-threads-schema";
import {
  WORK_ERROR_MAX_LENGTH,
  WORK_THREAD_MAX_QUEUED_PROMPTS,
  deriveWorkThreadAutoTitle,
  WORK_TURN_NONCE_PREFIX,
  WorkQueuedPromptSchema,
  WorkSessionUsageSchema,
  WorkTurnEmbedSchema,
  clampWorkTurnEmbed,
  hasWorkTurnEmbed,
  isHiddenWorkTurn,
  sanitizeWorkTurnSilentSentinel,
  stripWorkTurnBlocksDetails,
  truncateUtf8,
  type WorkAttachmentRef,
  type WorkLocalOrigin,
  type WorkQueuedPrompt,
  type WorkSessionUsage,
  type WorkTurnBlock,
  type WorkTurnEmbed,
  type WorkThreadSummary,
  type WorkTurnTerminalStatus,
} from "../../../community/work-threads";
import { createLogger } from "../../../logger";
import { listByMessageIds, listOwnedAttachmentsByIds } from "./attachment";
import { createMessage, getMessageByAuthorAndNonce, isMessageAttachmentConflict } from "./message";
import { planWorkTurnMetaRetention } from "./work-thread-meta-retention";
import { buildAccumulateTotalUsageSql, buildRecordSettledTurnSql, parseLastSettledTurnId, parseTotalUsage } from "./work-thread-usage";

const workLog = createLogger({ service: "community-work-thread" });

export async function resolveOwnedWorkAttachmentIds(
  db: Database,
  ownerUserId: string,
  rawAttachmentIds: readonly string[] | undefined,
): Promise<string[]> {
  const uniqueIds = [...new Set((rawAttachmentIds ?? []).map((id) => id.trim()).filter(Boolean))].slice(0, 10);
  if (uniqueIds.length === 0) return [];
  const rows = await listOwnedAttachmentsByIds(db, uniqueIds, ownerUserId, { uploadScope: "work_thread" });
  const validIds = rows.map((row) => row.id);
  if (validIds.length < uniqueIds.length) {
    const validSet = new Set(validIds);
    workLog.warn("work_turn_attachments_dropped", {
      ownerUserId,
      requestedCount: uniqueIds.length,
      droppedIds: uniqueIds.filter((id) => !validSet.has(id)),
    });
  }
  return validIds;
}

export async function createAssistantWorkMessageWithAttachmentFallback(
  db: Database,
  params: Omit<Parameters<typeof createMessage>[1], "expectedSeq" | "initialSeq">,
): Promise<NonNullable<Awaited<ReturnType<typeof createMessage>>>> {
  try {
    return await createMessage(db, params);
  } catch (error) {
    if (params.attachmentIds && params.attachmentIds.length > 0 && isMessageAttachmentConflict(error)) {
      const { attachmentIds: _dropped, ...withoutAttachments } = params;
      return await createMessage(db, withoutAttachments);
    }
    throw error;
  }
}

export interface WorkThreadRecord extends WorkThreadSummary {
  ownerUserId: string;
  externalSessionId: string | null;
  lastSettledTurnId?: string | null;
}

export interface WorkTurnSettlementInput {
  channelId: string;
  machineId: string;
  turnId: string;
  status: WorkTurnTerminalStatus;
  blocks: WorkTurnBlock[];
  finalText: string;
  resolvedModel?: string;
  resolvedEffort?: string;
  gitBranch?: string | null;
  externalSessionId?: string;
  usage?: WorkSessionUsage;
  durationMs?: number;
  attachmentIds?: string[];
  error?: string;
}

export interface ReconcileUnsyncedLocalWorkTurnInput extends WorkTurnSettlementInput {
  localOrigin: WorkLocalOrigin;
}

export type ReconcileUnsyncedLocalWorkTurnResult =
  | {
      alreadyPersisted: true;
      assistantMessageId: string | null;
      assistantSeq: number | null;
      thread: WorkThreadRecord;
      wasWaitingInput?: boolean;
    }
  | {
      alreadyPersisted: false;
      userMessage: NonNullable<Awaited<ReturnType<typeof createMessage>>> | null;
      userAttachments: WorkAttachmentRef[];
      assistantMessage: NonNullable<Awaited<ReturnType<typeof createMessage>>> | null;
      thread: WorkThreadRecord;
      wasWaitingInput?: boolean;
    };

export function parseQueuedPrompts(raw: string | null | undefined): WorkQueuedPrompt[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const items: WorkQueuedPrompt[] = [];
    for (const entry of parsed) {
      const res = WorkQueuedPromptSchema.safeParse(entry);
      if (res.success) items.push(res.data);
      if (items.length >= WORK_THREAD_MAX_QUEUED_PROMPTS) break;
    }
    return items;
  } catch {
    return [];
  }
}

export function parseSessionUsage(raw: string | null | undefined): WorkSessionUsage | null {
  if (!raw) return null;
  try {
    const res = WorkSessionUsageSchema.safeParse(JSON.parse(raw));
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

export function selectWorkThreadJoined(db: Database) {
  return db
    .select({
      meta: workThreadMeta,
      name: communityChannel.name,
      lastMessageAt: communityChannel.lastMessageAt,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId));
}

export function buildUnstartedChannelExists(db: Database, channelId: string) {
  return exists(
    db
      .select({ id: communityChannel.id })
      .from(communityChannel)
      .where(and(eq(communityChannel.id, channelId), isNull(communityChannel.lastMessageAt), eq(communityChannel.messageCount, 0))),
  );
}

export function buildWorkTurnSettlementMetaUpdate(
  db: Database,
  input: WorkTurnSettlementInput,
  opts: {
    activeCondition: SQL;
    clampedError: string | null;
    now: string;
    metaMessageIdsJsonSql?: SQL<string>;
    recordSilentSettled?: boolean;
  },
) {
  const { activeCondition, clampedError, now, metaMessageIdsJsonSql, recordSilentSettled } = opts;
  return db
    .update(workThreadMeta)
    .set({
      ...(input.externalSessionId !== undefined
        ? { externalSessionId: sql`CASE WHEN ${activeCondition} THEN ${input.externalSessionId} ELSE ${workThreadMeta.externalSessionId} END` }
        : {}),
      ...(input.resolvedModel !== undefined
        ? { model: sql`CASE WHEN ${activeCondition} THEN ${input.resolvedModel} ELSE ${workThreadMeta.model} END` }
        : {}),
      ...(input.resolvedEffort !== undefined
        ? { effort: sql`CASE WHEN ${activeCondition} THEN ${input.resolvedEffort} ELSE ${workThreadMeta.effort} END` }
        : {}),
      ...(input.gitBranch !== undefined
        ? { gitBranch: sql`CASE WHEN ${activeCondition} THEN ${input.gitBranch} ELSE ${workThreadMeta.gitBranch} END` }
        : {}),
      ...(input.usage !== undefined
        ? {
            lastUsageJson: sql`CASE WHEN ${activeCondition} THEN ${JSON.stringify(input.usage)} ELSE ${workThreadMeta.lastUsageJson} END`,
            totalUsageJson: buildAccumulateTotalUsageSql(workThreadMeta.totalUsageJson, input.turnId, input.usage),
          }
        : recordSilentSettled
          ? { totalUsageJson: buildRecordSettledTurnSql(workThreadMeta.totalUsageJson, input.turnId) }
          : {}),
      ...(metaMessageIdsJsonSql ? { metaMessageIdsJson: metaMessageIdsJsonSql } : {}),
      status: sql`CASE WHEN ${activeCondition} THEN ${input.status === "failed" ? "failed" : "idle"} ELSE ${workThreadMeta.status} END`,
      activeTurnId: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN NULL ELSE ${workThreadMeta.activeTurnId} END`,
      lastError: sql`CASE WHEN ${activeCondition} THEN ${clampedError} ELSE ${workThreadMeta.lastError} END`,
      updatedAt: now,
    })
    .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.machineId, input.machineId)));
}

export function buildWorkTurnEmbed(
  existing: Pick<WorkThreadRecord, "runtime" | "model" | "effort">,
  input: WorkTurnSettlementInput,
  clampedError: string | null,
  blocks: WorkTurnBlock[],
): WorkTurnEmbed {
  return clampWorkTurnEmbed({
    kind: "work_turn",
    turnId: input.turnId,
    runtime: existing.runtime,
    model: input.resolvedModel ?? existing.model,
    effort: input.resolvedEffort ?? existing.effort,
    status: input.status,
    error: clampedError,
    ...(input.usage ? { usage: input.usage } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    blocks,
  });
}

export async function getWorkThreadForOwner(
  db: Database,
  ownerUserId: string,
  channelId: string,
): Promise<WorkThreadRecord | null> {
  const rows = await selectWorkThreadJoined(db)
    .where(and(eq(workThreadMeta.channelId, channelId), eq(workThreadMeta.ownerUserId, ownerUserId)))
    .limit(1);
  const row = rows[0];
  return row ? toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }) : null;
}

export async function getWorkThreadForOwnerWithMachine(
  db: Database,
  ownerUserId: string,
  channelId: string,
): Promise<{ thread: WorkThreadRecord; machine: { id: string; status: string } | null } | null> {
  const [row] = await db
    .select({
      meta: workThreadMeta,
      name: communityChannel.name,
      lastMessageAt: communityChannel.lastMessageAt,
      machineRowId: sql<string | null>`${communityMachine.id}`.as("wt_machine_id"),
      machineStatus: sql<string | null>`${communityMachine.status}`.as("wt_machine_status"),
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .leftJoin(communityMachine, and(eq(communityMachine.id, workThreadMeta.machineId), eq(communityMachine.userId, ownerUserId)))
    .where(and(eq(workThreadMeta.channelId, channelId), eq(workThreadMeta.ownerUserId, ownerUserId)))
    .limit(1);
  if (!row) return null;
  return {
    thread: toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }),
    machine: row.machineRowId ? { id: row.machineRowId, status: row.machineStatus ?? "offline" } : null,
  };
}

export interface StartWorkTurnPrevious {
  status: "idle" | "failed";
  lastError: string | null;
  runtime: string;
  model: string | null;
  effort: string | null;
  externalSessionId: string | null;
}

export type StartWorkTurnResult =
  | { thread: WorkThreadRecord; previous: StartWorkTurnPrevious }
  | { rejected: "thread_started" };

export async function startWorkTurn(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    turnId: string;
    runtime?: string;
    model?: string | null;
    effort?: string | null;
    requireFailedStatus?: boolean;
  },
): Promise<StartWorkTurnResult | null> {
  const now = new Date().toISOString();
  const turnNonce = `${WORK_TURN_NONCE_PREFIX}${input.turnId}`;
  const turnNotCompleted = notExists(
    db
      .select({ id: communityMessage.id })
      .from(communityMessage)
      .where(
        and(
          eq(communityMessage.authorId, input.ownerUserId),
          eq(communityMessage.clientNonce, turnNonce),
          isNotNull(communityMessage.clientNonce),
        ),
      ),
  );
  const turnNotSettled = sql`(${workThreadMeta.totalUsageJson} IS NULL OR json_valid(${workThreadMeta.totalUsageJson}) != 1 OR json_type(${workThreadMeta.totalUsageJson}) != 'object' OR COALESCE(json_extract(${workThreadMeta.totalUsageJson}, '$.lastSettledTurnId'), '') != ${input.turnId})`;
  const runtimeAllowed = input.runtime !== undefined
    ? or(
        eq(workThreadMeta.runtime, input.runtime),
        and(isNull(workThreadMeta.externalSessionId), buildUnstartedChannelExists(db, input.channelId)),
      )
    : undefined;
  const [prevRows, claimed] = await db.batch([
    db
      .select({
        name: communityChannel.name,
        status: workThreadMeta.status,
        lastError: workThreadMeta.lastError,
        runtime: workThreadMeta.runtime,
        model: workThreadMeta.model,
        effort: workThreadMeta.effort,
        externalSessionId: workThreadMeta.externalSessionId,
        lastMessageAt: communityChannel.lastMessageAt,
        messageCount: communityChannel.messageCount,
      })
      .from(workThreadMeta)
      .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
      .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId)))
      .limit(1),
    db
      .update(workThreadMeta)
      .set({
        status: "running",
        activeTurnId: input.turnId,
        lastError: null,
        ...(input.runtime !== undefined
          ? {
              runtime: input.runtime,
              externalSessionId: sql`CASE WHEN ${workThreadMeta.runtime} != ${input.runtime} THEN NULL ELSE ${workThreadMeta.externalSessionId} END`,
            }
          : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(workThreadMeta.channelId, input.channelId),
          eq(workThreadMeta.ownerUserId, input.ownerUserId),
          input.requireFailedStatus
            ? eq(workThreadMeta.status, "failed")
            : sql`${workThreadMeta.status} NOT IN ('running', 'waiting_input')`,
          turnNotCompleted,
          turnNotSettled,
          ...(runtimeAllowed ? [runtimeAllowed] : []),
        ),
      )
      .returning(),
  ]);
  const prev = prevRows[0];
  if (!prev) return null;
  const updatedMeta = claimed[0];
  if (!updatedMeta) {
    if (
      prev.status !== "running"
      && prev.status !== "waiting_input"
      && input.runtime !== undefined
      && prev.runtime !== input.runtime
      && (prev.externalSessionId !== null || prev.lastMessageAt !== null || prev.messageCount > 0)
    ) {
      return { rejected: "thread_started" };
    }
    return null;
  }
  const thread = toWorkThreadRecord(updatedMeta, { name: prev.name, lastMessageAt: prev.lastMessageAt });
  return {
    thread,
    previous: {
      status: prev.status === "failed" ? "failed" : "idle",
      lastError: prev.lastError,
      runtime: prev.runtime,
      model: prev.model,
      effort: prev.effort,
      externalSessionId: prev.externalSessionId,
    },
  };
}

export function toWorkThreadRecord(
  meta: WorkThreadMetaRow,
  channel: { name: string | null; lastMessageAt: string | null },
): WorkThreadRecord {
  return {
    channelId: meta.channelId,
    ownerUserId: meta.ownerUserId,
    title: channel.name ?? "",
    projectId: meta.projectId,
    machineId: meta.machineId,
    cwd: meta.cwd,
    gitBranch: meta.gitBranch,
    runtime: meta.runtime,
    model: meta.model,
    effort: meta.effort,
    externalSessionId: meta.externalSessionId,
    status: meta.status,
    activeTurnId: meta.activeTurnId,
    lastError: meta.lastError,
    pinnedAt: meta.pinnedAt ?? null,
    archivedAt: meta.archivedAt ?? null,
    queuedPrompts: parseQueuedPrompts(meta.queuedJson),
    lastUsage: parseSessionUsage(meta.lastUsageJson),
    totalUsage: parseTotalUsage(meta.totalUsageJson),
    lastSettledTurnId: parseLastSettledTurnId(meta.totalUsageJson),
    lastMessageAt: channel.lastMessageAt,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

async function getWorkThreadForMachine(
  db: Database,
  channelId: string,
  machineId: string,
): Promise<{ thread: WorkThreadRecord; metaMessageIdsJson: string } | null> {
  const rows = await selectWorkThreadJoined(db)
    .where(and(eq(workThreadMeta.channelId, channelId), eq(workThreadMeta.machineId, machineId)))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    thread: toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }),
    metaMessageIdsJson: row.meta.metaMessageIdsJson,
  };
}

export async function runWorkThreadUpdateAndReload(
  db: Database,
  statements: readonly [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]],
  where: SQL,
  opts?: { requireFirstRow?: boolean; dynamic?: boolean },
): Promise<WorkThreadRecord | null> {
  const selectQuery = selectWorkThreadJoined(db).where(where).limit(1);
  const all = [...statements, selectQuery] as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]];
  const results = opts?.dynamic ? await runBatchDynamic(db, all) : await runAtomicBatch(db, all);
  if (opts?.requireFirstRow && ((results[0] as unknown[])?.length ?? 0) === 0) return null;
  const row = (results[results.length - 1] as Awaited<typeof selectQuery>)?.[0];
  return row ? toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }) : null;
}

export async function getWorkThreadForMachineWithPriors(
  db: Database,
  channelId: string,
  machineId: string,
  assistantNonce: string,
  userNonce?: string,
) {
  const priorAssistantMsg = alias(communityMessage, "wt_prior_asst");
  const priorUserMsg = userNonce ? alias(communityMessage, "wt_prior_user") : null;
  const nonceJoin = (
    tbl: typeof priorAssistantMsg | NonNullable<typeof priorUserMsg>,
    nonce: string,
  ) => and(eq(tbl.authorId, workThreadMeta.ownerUserId), eq(tbl.clientNonce, nonce), isNotNull(tbl.clientNonce));
  const baseQuery = db
    .select({
      meta: workThreadMeta,
      name: communityChannel.name,
      lastMessageAt: communityChannel.lastMessageAt,
      priorAssistantId: sql<string | null>`${priorAssistantMsg.id}`.as("wt_prior_asst_id"),
      priorAssistantSeq: sql<number | null>`${priorAssistantMsg.seq}`.as("wt_prior_asst_seq"),
      ...(priorUserMsg ? { priorUserId: sql<string | null>`${priorUserMsg.id}`.as("wt_prior_user_id") } : {}),
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .leftJoin(priorAssistantMsg, nonceJoin(priorAssistantMsg, assistantNonce));
  const query = priorUserMsg ? baseQuery.leftJoin(priorUserMsg, nonceJoin(priorUserMsg, userNonce!)) : baseQuery;
  const rows = await query
    .where(and(eq(workThreadMeta.channelId, channelId), eq(workThreadMeta.machineId, machineId)))
    .limit(1);
  const row = rows[0] as (typeof rows)[number] & { priorUserId?: string | null } | undefined;
  if (!row) return null;
  return {
    thread: toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }),
    metaMessageIdsJson: row.meta.metaMessageIdsJson,
    priorAssistant:
      row.priorAssistantId !== null && row.priorAssistantSeq !== null
        ? { id: row.priorAssistantId, seq: row.priorAssistantSeq }
        : null,
    hasPriorUser: Boolean(row.priorUserId),
  };
}

export async function reconcileUnsyncedLocalWorkTurn(
  db: Database,
  input: ReconcileUnsyncedLocalWorkTurnInput,
): Promise<ReconcileUnsyncedLocalWorkTurnResult | null> {
  const assistantNonce = `${WORK_TURN_NONCE_PREFIX}${input.turnId}`;
  const userNonce = input.localOrigin.clientNonce ?? `srv:work-local-user:${input.turnId}`;
  const existingRow = await getWorkThreadForMachineWithPriors(
    db,
    input.channelId,
    input.machineId,
    assistantNonce,
    userNonce,
  );
  if (!existingRow) return null;
  const existing = existingRow.thread;
  const { priorAssistant, hasPriorUser } = existingRow;

  if (priorAssistant) {
    return {
      alreadyPersisted: true,
      assistantMessageId: priorAssistant.id,
      assistantSeq: priorAssistant.seq,
      thread: existing,
    };
  }
  if (existing.lastSettledTurnId === input.turnId) {
    return {
      alreadyPersisted: true,
      assistantMessageId: null,
      assistantSeq: null,
      thread: existing,
    };
  }

  const requestedAttachments = input.localOrigin.attachments ?? [];
  const uniqueAttachmentIds = [...new Set(requestedAttachments.map((att) => att.id))];
  const ownedRows =
    uniqueAttachmentIds.length > 0
      ? await listOwnedAttachmentsByIds(db, uniqueAttachmentIds, existing.ownerUserId, {
          excludeUploadScope: "remote_clone",
          disallowOtherChannelId: input.channelId,
        })
      : [];
  if (uniqueAttachmentIds.length > 0 && ownedRows.length < uniqueAttachmentIds.length) {
    const validSet = new Set(ownedRows.map((row) => row.id));
    workLog.warn("work_local_origin_attachments_dropped", {
      channelId: input.channelId,
      ownerUserId: existing.ownerUserId,
      droppedIds: uniqueAttachmentIds.filter((id) => !validSet.has(id)),
    });
  }

  const hasUserContent = input.localOrigin.prompt.trim().length > 0 || (input.localOrigin.attachments?.length ?? 0) > 0;

  let userMessage: NonNullable<Awaited<ReturnType<typeof createMessage>>> | null = null;
  let userAttachments: WorkAttachmentRef[] = [];

  if (!hasPriorUser && hasUserContent) {
    const hydratedAttachments: WorkAttachmentRef[] = [];
    for (const row of ownedRows) {
      if (!row) continue;
      hydratedAttachments.push({
        id: row.id,
        filename: row.filename,
        contentType: row.contentType ?? "application/octet-stream",
        size: row.size ?? 0,
      });
    }
    const attachmentIds = hydratedAttachments.map((att) => att.id);

    if (input.localOrigin.prompt.trim().length > 0 || attachmentIds.length > 0) {
      const autoTitle = deriveWorkThreadAutoTitle(input.localOrigin.prompt);
      const titleUpdate = !existing.title.trim() && autoTitle
        ? [
            db
              .update(communityChannel)
              .set({ name: autoTitle })
              .where(
                and(
                  eq(communityChannel.id, input.channelId),
                  eq(communityChannel.type, "work_thread"),
                  sql`trim(${communityChannel.name}) = ''`,
                ),
              ),
          ]
        : [];

      const insertUserMessage = (withAttachments: boolean) =>
        createMessage(db, {
          authorId: existing.ownerUserId,
          authorKind: "human",
          channelId: input.channelId,
          content: input.localOrigin.prompt,
          type: "default",
          clientNonce: userNonce,
          includeAuthorProfile: true,
          ...(withAttachments && attachmentIds.length > 0 ? { attachmentIds } : {}),
          ...(titleUpdate.length > 0 ? { extraStatements: titleUpdate } : {}),
        });

      try {
        userMessage = await insertUserMessage(true);
        userAttachments = hydratedAttachments;
      } catch (error) {
        if (attachmentIds.length > 0 && isMessageAttachmentConflict(error)) {
          try {
            userMessage = await insertUserMessage(false);
            userAttachments = [];
          } catch (retryError) {
            const winner = await getMessageByAuthorAndNonce(db, existing.ownerUserId, userNonce);
            if (!winner) throw retryError;
          }
        } else {
          const winner = await getMessageByAuthorAndNonce(db, existing.ownerUserId, userNonce);
          if (!winner) throw error;
        }
      }
    }
  }

  const now = new Date().toISOString();
  const clampedError = input.error ? truncateUtf8(input.error, WORK_ERROR_MAX_LENGTH) : null;
  const canUpdateActive = sql`(${workThreadMeta.activeTurnId} IS NULL OR ${workThreadMeta.activeTurnId} = ${input.turnId})`;

  const buildMetaUpdate = (metaMessageIdsJsonSql?: SQL<string>, recordSilentSettled = false) =>
    buildWorkTurnSettlementMetaUpdate(db, input, {
      activeCondition: canUpdateActive,
      clampedError,
      now,
      metaMessageIdsJsonSql,
      recordSilentSettled,
    });

  const projectUpdate = existing.projectId && (existing.activeTurnId === null || existing.activeTurnId === input.turnId) && input.gitBranch !== undefined
    ? [
        db
          .update(workProject)
          .set({ gitBranch: input.gitBranch, updatedAt: now })
          .where(and(eq(workProject.id, existing.projectId), eq(workProject.ownerUserId, existing.ownerUserId))),
      ]
    : [];

  const assistantAttachmentIds = await resolveOwnedWorkAttachmentIds(db, existing.ownerUserId, input.attachmentIds);
  const rawBlocks = stripWorkTurnBlocksDetails(input.blocks);
  const hasAssistantPayload =
    !isHiddenWorkTurn({
      status: input.status,
      finalText: input.finalText,
      blocks: rawBlocks,
      error: clampedError,
      attachmentCount: assistantAttachmentIds.length,
    })
    && (input.finalText.length > 0 || rawBlocks.length > 0 || assistantAttachmentIds.length > 0 || Boolean(clampedError));
  let assistantMessage: NonNullable<Awaited<ReturnType<typeof createMessage>>> | null = null;

  let refreshed: WorkThreadRecord;
  if (hasAssistantPayload) {
    const sanitized = sanitizeWorkTurnSilentSentinel(rawBlocks, input.finalText);
    const embed = buildWorkTurnEmbed(existing, input, clampedError, sanitized.blocks);
    const assistantMessageId = nanoid();
    const retention = planWorkTurnMetaRetention(db, {
      channelId: input.channelId,
      existingMetaMessageIdsJson: existingRow.metaMessageIdsJson,
      assistantMessageId,
      hasPrunableMeta: embed.blocks.length > 0 || embed.usage !== undefined,
      now,
    });
    const metaUpdate = buildMetaUpdate(retention.metaMessageIdsJsonSql);
    try {
      assistantMessage = await createAssistantWorkMessageWithAttachmentFallback(db, {
        id: assistantMessageId,
        authorId: existing.ownerUserId,
        authorKind: "bot",
        attachmentUploadScope: "work_thread",
        channelId: input.channelId,
        content: sanitized.finalText,
        type: "default",
        embeds: JSON.stringify([embed]),
        ...(assistantAttachmentIds.length > 0 ? { attachmentIds: assistantAttachmentIds } : {}),
        clientNonce: assistantNonce,
        skipAuthorWatermark: true,
        includeAuthorProfile: true,
        extraStatements: [metaUpdate, ...projectUpdate, ...retention.pruneStatements],
      });
    } catch (error) {
      const winner = await getMessageByAuthorAndNonce(db, existing.ownerUserId, assistantNonce);
      if (winner) {
        const afterRace = (await getWorkThreadForMachine(db, input.channelId, input.machineId))?.thread ?? existing;
        return { alreadyPersisted: true, assistantMessageId: winner.id, assistantSeq: winner.seq, thread: afterRace };
      }
      throw error;
    }
    refreshed = (await getWorkThreadForMachine(db, input.channelId, input.machineId))?.thread ?? existing;
  } else {
    if (!userMessage && hasPriorUser && existing.activeTurnId !== input.turnId) {
      return { alreadyPersisted: true, assistantMessageId: null, assistantSeq: null, thread: existing };
    }
    refreshed =
      (await runWorkThreadUpdateAndReload(
        db,
        [buildMetaUpdate(undefined, true), ...projectUpdate],
        and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.machineId, input.machineId))!,
      )) ?? existing;
    if (!userMessage && hasPriorUser) {
      return {
        alreadyPersisted: true,
        assistantMessageId: null,
        assistantSeq: null,
        thread: refreshed,
        wasWaitingInput: existing.status === "waiting_input" && refreshed.status !== "waiting_input",
      };
    }
  }

  return {
    alreadyPersisted: false,
    userMessage,
    userAttachments,
    assistantMessage,
    thread: refreshed,
    wasWaitingInput: existing.status === "waiting_input" && refreshed.status !== "waiting_input",
  };
}

export interface RetryableWorkThreadMessageRow {
  id: string;
  channelId: string;
  seq: number;
  authorId: string;
  content: string;
  type: string;
  embeds: unknown;
  clientNonce: string | null;
  createdAt: string;
  deletedAt: string | null;
  attachments: WorkAttachmentRef[];
  hasNewerHumanMessage: boolean;
}

function isWorkTurnMessageRow(row: { clientNonce: string | null; embeds: string | null }): boolean {
  if (row.clientNonce?.startsWith(WORK_TURN_NONCE_PREFIX)) return true;
  if (!row.embeds) return false;
  try {
    const parsed = JSON.parse(row.embeds) as unknown;
    return Array.isArray(parsed) && hasWorkTurnEmbed(parsed);
  } catch {
    return false;
  }
}

export async function getWorkThreadMessageForRetry(
  db: Database,
  input: {
    channelId: string;
    messageId: string;
    authorId: string;
  },
): Promise<RetryableWorkThreadMessageRow | null> {
  const rows = await db
    .select({
      id: communityMessage.id,
      channelId: communityMessage.channelId,
      seq: communityMessage.seq,
      authorId: communityMessage.authorId,
      content: communityMessage.content,
      type: communityMessage.type,
      embeds: communityMessage.embeds,
      clientNonce: communityMessage.clientNonce,
      createdAt: communityMessage.createdAt,
      deletedAt: communityMessage.deletedAt,
    })
    .from(communityMessage)
    .where(
      and(
        eq(communityMessage.id, input.messageId),
        eq(communityMessage.channelId, input.channelId),
        eq(communityMessage.authorId, input.authorId),
      ),
    )
    .limit(1);
  const row = rows[0];
  if (!row || row.deletedAt) return null;
  let parsedEmbeds: unknown = undefined;
  if (row.embeds) {
    try {
      parsedEmbeds = JSON.parse(row.embeds);
    } catch {
      parsedEmbeds = undefined;
    }
  }
  const [attRows, newerRows] = await Promise.all([
    listByMessageIds(db, [row.id]),
    db
      .select({
        type: communityMessage.type,
        embeds: communityMessage.embeds,
        clientNonce: communityMessage.clientNonce,
      })
      .from(communityMessage)
      .where(
        and(
          eq(communityMessage.channelId, input.channelId),
          gt(communityMessage.seq, row.seq),
          isNull(communityMessage.deletedAt),
        ),
      )
      .orderBy(desc(communityMessage.seq))
      .limit(20),
  ]);
  const attachments: WorkAttachmentRef[] = attRows.map((att) => ({
    id: att.id,
    filename: att.filename,
    contentType: att.contentType ?? "application/octet-stream",
    size: att.size ?? 0,
  }));
  const hasNewerHumanMessage = newerRows.some(
    (candidate) => candidate.type === "default" && !isWorkTurnMessageRow(candidate),
  );
  return {
    id: row.id,
    channelId: row.channelId,
    seq: row.seq,
    authorId: row.authorId,
    content: row.content,
    type: row.type,
    embeds: parsedEmbeds,
    clientNonce: row.clientNonce,
    createdAt: row.createdAt,
    deletedAt: row.deletedAt,
    attachments,
    hasNewerHumanMessage,
  };
}

function isFailedWorkTurnEmbed(rawEmbeds: string | null, excludeTurnId?: string): boolean {
  if (!rawEmbeds) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawEmbeds);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  return parsed.some((entry) => {
    const res = WorkTurnEmbedSchema.safeParse(entry);
    return (
      res.success
      && res.data.status === "failed"
      && (!excludeTurnId || res.data.turnId !== excludeTurnId)
    );
  });
}

export async function listFailedWorkTurnMessagesAfterSeq(
  db: Database,
  input: {
    channelId: string;
    afterSeq: number;
    excludeTurnId?: string;
    limit?: number;
  },
): Promise<Array<{ id: string; seq: number }>> {
  const rows = await db
    .select({
      id: communityMessage.id,
      seq: communityMessage.seq,
      embeds: communityMessage.embeds,
      clientNonce: communityMessage.clientNonce,
    })
    .from(communityMessage)
    .where(
      and(
        eq(communityMessage.channelId, input.channelId),
        gt(communityMessage.seq, input.afterSeq),
        isNull(communityMessage.deletedAt),
      ),
    )
    .orderBy(asc(communityMessage.seq))
    .limit(input.limit ?? 20);

  const excludedNonce = input.excludeTurnId
    ? `${WORK_TURN_NONCE_PREFIX}${input.excludeTurnId}`
    : null;
  const failed: Array<{ id: string; seq: number }> = [];
  for (const row of rows) {
    if (!row.clientNonce?.startsWith(WORK_TURN_NONCE_PREFIX)) {
      break;
    }
    if (excludedNonce && row.clientNonce === excludedNonce) {
      continue;
    }
    if (isFailedWorkTurnEmbed(row.embeds, input.excludeTurnId)) {
      failed.push({ id: row.id, seq: row.seq });
    }
  }
  return failed;
}
