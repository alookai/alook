import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { runAtomicBatch, runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import { communityChannel, communityChannelMember } from "../../community-schema";
import { upsertParticipatingCursorsBuilder } from "../../../community/kernel/cursor";
import { workProject, workThreadMeta } from "../../work-threads-schema";
import { isUniqueConstraintError } from "../../../lib/db-errors";
import {
  WORK_ERROR_MAX_LENGTH,
  WORK_THREAD_MAX_QUEUED_PROMPTS,
  WORK_TURN_NONCE_PREFIX,
  isHiddenWorkTurn,
  sanitizeWorkTurnSilentSentinel,
  stripWorkTurnBlocksDetails,
  truncateUtf8,
  type WorkQueuedPrompt,
  type WorkSessionUsage,
  type WorkThreadSummary,
} from "../../../community/work-threads";
import { generateGroupDmId } from "./group-dm";
import { createMessage, getMessageByAuthorAndNonce } from "./message";
import {
  buildUnstartedChannelExists,
  buildWorkTurnEmbed,
  buildWorkTurnSettlementMetaUpdate,
  createAssistantWorkMessageWithAttachmentFallback,
  getWorkThreadForMachineWithPriors,
  getWorkThreadForOwner,
  getWorkThreadForOwnerWithMachine,
  getWorkThreadMessageForRetry,
  listFailedWorkTurnMessagesAfterSeq,
  parseQueuedPrompts,
  resolveOwnedWorkAttachmentIds,
  runWorkThreadUpdateAndReload,
  selectWorkThreadJoined,
  startWorkTurn,
  toWorkThreadRecord,
  type RetryableWorkThreadMessageRow,
  type StartWorkTurnPrevious,
  type StartWorkTurnResult,
  type WorkThreadRecord,
  type WorkTurnSettlementInput,
} from "./work-thread-local-sync";
import { planWorkTurnMetaRetention } from "./work-thread-meta-retention";

const MAX_QUEUE_CAS_ATTEMPTS = 3;

function queuedJsonMatches(queuedJson: string | null) {
  return queuedJson === null ? isNull(workThreadMeta.queuedJson) : eq(workThreadMeta.queuedJson, queuedJson);
}

export type CompleteWorkTurnResult =
  | {
      isDuplicate: false;
      message: NonNullable<Awaited<ReturnType<typeof createMessage>>> | null;
      thread: WorkThreadRecord;
      wasWaitingInput?: boolean;
    }
  | {
      isDuplicate: true;
      messageId: string;
      seq: number;
      thread: WorkThreadRecord;
    };

export function toWorkThreadSummary(record: WorkThreadRecord): WorkThreadSummary {
  const { ownerUserId: _owner, lastSettledTurnId: _settled, ...summary } = record;
  return {
    ...summary,
    externalSessionId: record.externalSessionId ?? null,
  };
}

export {
  toWorkProjectSummary,
  listWorkProjectsForOwner,
  getWorkProjectForOwner,
  upsertWorkProject,
  updateWorkProject,
  deleteWorkProject,
} from "./work-project";
export {
  getWorkThreadDailyUsage,
  type WorkThreadDailyUsageSummary,
  type WorkThreadUsageDay,
} from "./work-thread-usage";

export async function listWorkThreadsForOwner(
  db: Database,
  ownerUserId: string,
  opts?: { includeArchived?: boolean },
): Promise<WorkThreadSummary[]> {
  const rows = await selectWorkThreadJoined(db)
    .where(
      opts?.includeArchived
        ? eq(workThreadMeta.ownerUserId, ownerUserId)
        : and(eq(workThreadMeta.ownerUserId, ownerUserId), isNull(workThreadMeta.archivedAt)),
    )
    .orderBy(desc(workThreadMeta.updatedAt));
  return rows.map((row) => toWorkThreadSummary(toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt })));
}

export {
  getWorkThreadForOwner,
  getWorkThreadForOwnerWithMachine,
  getWorkThreadMessageForRetry,
  listFailedWorkTurnMessagesAfterSeq,
  startWorkTurn,
  type RetryableWorkThreadMessageRow,
  type StartWorkTurnPrevious,
  type StartWorkTurnResult,
};

async function selectWorkThreadRowByChannelId(
  db: Database,
  channelId: string,
): Promise<{ record: WorkThreadRecord; metaMessageIdsJson: string } | null> {
  const rows = await selectWorkThreadJoined(db).where(eq(workThreadMeta.channelId, channelId)).limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    record: toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }),
    metaMessageIdsJson: row.meta.metaMessageIdsJson,
  };
}

export async function getWorkThreadByChannelId(db: Database, channelId: string): Promise<WorkThreadRecord | null> {
  const row = await selectWorkThreadRowByChannelId(db, channelId);
  return row ? row.record : null;
}

export async function createWorkThread(
  db: Database,
  ownerUserId: string,
  input: {
    projectId?: string | null;
    machineId?: string | null;
    cwd?: string | null;
    gitBranch?: string | null;
    title?: string;
    runtime: string;
    model?: string | null;
    effort?: string | null;
  },
): Promise<WorkThreadRecord> {
  const now = new Date().toISOString();
  const title = input.title?.trim() ?? "";
  const baseFields = {
    ownerUserId,
    projectId: input.projectId ?? null,
    machineId: input.machineId ?? null,
    cwd: input.cwd ?? null,
    gitBranch: input.gitBranch ?? null,
    runtime: input.runtime,
    model: input.model ?? null,
    effort: input.effort ?? null,
    externalSessionId: null,
    status: "idle" as const,
    activeTurnId: null,
    lastError: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
  };
  let channelId = "";

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidateId = generateGroupDmId();
    try {
      await db.batch([
        db.insert(communityChannel).values({
          id: candidateId,
          serverId: null,
          categoryId: null,
          name: title,
          type: "work_thread",
          topic: "",
          position: 0,
          parentChannelId: null,
          creatorId: ownerUserId,
          messageCount: 0,
          archived: 0,
          parentMessageId: null,
          defaultNotificationLevel: "mentions",
          lastMessageAt: null,
          createdAt: now,
        }),
        db.insert(communityChannelMember).values({
          id: nanoid(),
          channelId: candidateId,
          userId: ownerUserId,
          relation: "access",
          source: "added",
          addedBy: ownerUserId,
          addedAt: now,
        }),
        db.insert(workThreadMeta).values({
          channelId: candidateId,
          ...baseFields,
          queuedJson: null,
          lastUsageJson: null,
          totalUsageJson: null,
          metaMessageIdsJson: "[]",
        }),
        upsertParticipatingCursorsBuilder(db, candidateId, [ownerUserId]),
      ]);
      channelId = candidateId;
      break;
    } catch (error) {
      if (!isUniqueConstraintError(error) || attempt === 4) throw error;
    }
  }

  return {
    channelId,
    title,
    ...baseFields,
    queuedPrompts: [],
    lastUsage: null,
    totalUsage: null,
    lastMessageAt: null,
  };
}

export type UpdateWorkThreadMetaResult =
  | {
      ok: true;
      thread: WorkThreadRecord;
      runtimeChanged: boolean;
      previousActiveTurnId: string | null;
    }
  | {
      ok: false;
      reason: "not_found" | "turn_active" | "thread_started";
    };

export async function updateWorkThreadMeta(
  db: Database,
  ownerUserId: string,
  channelId: string,
  patch: {
    title?: string;
    runtime?: string;
    model?: string | null;
    effort?: string | null;
    pinned?: boolean;
    archived?: boolean;
  },
): Promise<UpdateWorkThreadMetaResult> {
  const now = new Date().toISOString();
  const canBatchTitle = patch.title !== undefined && patch.runtime === undefined;
  const selectPrev = db
    .select({
      name: communityChannel.name,
      runtime: workThreadMeta.runtime,
      status: workThreadMeta.status,
      activeTurnId: workThreadMeta.activeTurnId,
      externalSessionId: workThreadMeta.externalSessionId,
      lastMessageAt: communityChannel.lastMessageAt,
      messageCount: communityChannel.messageCount,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .where(and(eq(workThreadMeta.channelId, channelId), eq(workThreadMeta.ownerUserId, ownerUserId)))
    .limit(1);
  const updateMeta = db
    .update(workThreadMeta)
    .set({
      ...(patch.runtime !== undefined
        ? {
            runtime: patch.runtime,
            externalSessionId: sql`CASE WHEN ${workThreadMeta.runtime} != ${patch.runtime} THEN NULL
              ELSE ${workThreadMeta.externalSessionId} END`,
          }
        : {}),
      ...(patch.model !== undefined ? { model: patch.model } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      ...(patch.pinned !== undefined ? { pinnedAt: patch.pinned ? now : null } : {}),
      ...(patch.archived !== undefined
        ? { archivedAt: patch.archived ? now : null, ...(patch.archived ? { queuedJson: null } : {}) }
        : {}),
      updatedAt: now,
    })
    .where(
      and(
        eq(workThreadMeta.channelId, channelId),
        eq(workThreadMeta.ownerUserId, ownerUserId),
        ...(patch.runtime !== undefined
          ? [
              or(
                eq(workThreadMeta.runtime, patch.runtime),
                and(
                  sql`${workThreadMeta.status} NOT IN ('running', 'waiting_input')`,
                  isNull(workThreadMeta.externalSessionId),
                  buildUnstartedChannelExists(db, channelId),
                )!,
              )!,
            ]
          : []),
      ),
    )
    .returning();
  const titleUpdateStmts = canBatchTitle
    ? [
        db
          .update(communityChannel)
          .set({ name: patch.title! })
          .where(
            and(
              eq(communityChannel.id, channelId),
              eq(communityChannel.type, "work_thread"),
              exists(
                db
                  .select({ channelId: workThreadMeta.channelId })
                  .from(workThreadMeta)
                  .where(and(eq(workThreadMeta.channelId, channelId), eq(workThreadMeta.ownerUserId, ownerUserId))),
              ),
            ),
          ),
      ]
    : [];
  const [prevRows, updatedRows] = (await runAtomicBatch(db, [selectPrev, updateMeta, ...titleUpdateStmts])) as [
    Awaited<typeof selectPrev>,
    Awaited<typeof updateMeta>,
  ];
  const prev = prevRows[0];
  if (!prev) return { ok: false, reason: "not_found" };
  const updatedMeta = updatedRows[0];
  if (!updatedMeta) {
    const started = prev.externalSessionId !== null || prev.lastMessageAt !== null || prev.messageCount > 0;
    return { ok: false, reason: started ? "thread_started" : "turn_active" };
  }
  if (patch.title !== undefined && !canBatchTitle) {
    await db
      .update(communityChannel)
      .set({ name: patch.title })
      .where(and(eq(communityChannel.id, channelId), eq(communityChannel.type, "work_thread")));
  }
  const thread = toWorkThreadRecord(updatedMeta, {
    name: patch.title !== undefined ? patch.title : prev.name,
    lastMessageAt: prev.lastMessageAt,
  });
  return {
    ok: true,
    thread,
    runtimeChanged: patch.runtime !== undefined && prev.runtime !== patch.runtime,
    previousActiveTurnId:
      (prev.status === "running" || prev.status === "waiting_input") && prev.activeTurnId
        ? prev.activeTurnId
        : null,
  };
}

export async function recordWorkSession(
  db: Database,
  input: {
    channelId: string;
    machineId: string;
    turnId: string;
    externalSessionId?: string;
    resolvedModel?: string;
    resolvedEffort?: string;
    gitBranch?: string | null;
    usage?: WorkSessionUsage;
  },
): Promise<WorkThreadRecord | null> {
  const existing = await getWorkThreadByChannelId(db, input.channelId);
  if (!existing || existing.machineId !== input.machineId || existing.activeTurnId !== input.turnId) return null;
  const now = new Date().toISOString();
  const activeTurnMatches = exists(
    db
      .select({ channelId: workThreadMeta.channelId })
      .from(workThreadMeta)
      .where(
        and(
          eq(workThreadMeta.channelId, input.channelId),
          eq(workThreadMeta.machineId, input.machineId),
          eq(workThreadMeta.activeTurnId, input.turnId),
        ),
      ),
  );
  const updateMeta = db
    .update(workThreadMeta)
    .set({
      ...(input.externalSessionId !== undefined ? { externalSessionId: input.externalSessionId } : {}),
      ...(input.resolvedModel !== undefined ? { model: input.resolvedModel } : {}),
      ...(input.resolvedEffort !== undefined ? { effort: input.resolvedEffort } : {}),
      ...(input.gitBranch !== undefined ? { gitBranch: input.gitBranch } : {}),
      ...(input.usage !== undefined ? { lastUsageJson: JSON.stringify(input.usage) } : {}),
      updatedAt: now,
    })
    .where(
      and(
        eq(workThreadMeta.channelId, input.channelId),
        eq(workThreadMeta.machineId, input.machineId),
        eq(workThreadMeta.activeTurnId, input.turnId),
      ),
    )
    .returning();
  const stmts = [
    updateMeta,
    ...(existing.projectId && input.gitBranch !== undefined
      ? [
          db
            .update(workProject)
            .set({ gitBranch: input.gitBranch, updatedAt: now })
            .where(and(eq(workProject.id, existing.projectId), activeTurnMatches)),
        ]
      : []),
  ];
  const [updatedRows] = (await runAtomicBatch(db, stmts)) as [Awaited<typeof updateMeta>];
  const updatedMeta = updatedRows?.[0];
  if (!updatedMeta) return null;
  return toWorkThreadRecord(updatedMeta, { name: existing.title, lastMessageAt: existing.lastMessageAt });
}

export async function setWorkThreadWaitingInput(
  db: Database,
  input: {
    channelId: string;
    machineId: string;
    turnId: string;
    waiting: boolean;
  },
): Promise<WorkThreadRecord | null> {
  const now = new Date().toISOString();
  const nextStatus = input.waiting ? "waiting_input" : "running";
  const updateStmt = db
    .update(workThreadMeta)
    .set({ status: nextStatus, updatedAt: now })
    .where(
      and(
        eq(workThreadMeta.channelId, input.channelId),
        eq(workThreadMeta.machineId, input.machineId),
        eq(workThreadMeta.activeTurnId, input.turnId),
      ),
    )
    .returning({ channelId: workThreadMeta.channelId });
  return runWorkThreadUpdateAndReload(db, [updateStmt], eq(workThreadMeta.channelId, input.channelId), {
    requireFirstRow: true,
  });
}

export async function completeWorkTurn(
  db: Database,
  input: WorkTurnSettlementInput & { requireActiveTurn?: boolean },
): Promise<CompleteWorkTurnResult | null> {
  const clientNonce = `${WORK_TURN_NONCE_PREFIX}${input.turnId}`;
  const existingRow = await getWorkThreadForMachineWithPriors(db, input.channelId, input.machineId, clientNonce);
  if (!existingRow) return null;
  const existing = existingRow.thread;

  if (existingRow.priorAssistant) {
    return {
      isDuplicate: true,
      messageId: existingRow.priorAssistant.id,
      seq: existingRow.priorAssistant.seq,
      thread: existing,
    };
  }
  if (existing.lastSettledTurnId === input.turnId) {
    return { isDuplicate: true, messageId: "", seq: 0, thread: existing };
  }
  if (input.requireActiveTurn && existing.activeTurnId !== input.turnId) {
    return null;
  }

  const now = new Date().toISOString();
  const clampedError = input.error ? truncateUtf8(input.error, WORK_ERROR_MAX_LENGTH) : null;
  const attachmentIds = await resolveOwnedWorkAttachmentIds(db, existing.ownerUserId, input.attachmentIds);
  const rawBlocks = stripWorkTurnBlocksDetails(input.blocks);
  const skipAssistantMessage = isHiddenWorkTurn({
    status: input.status, finalText: input.finalText, blocks: rawBlocks, error: clampedError, attachmentCount: attachmentIds.length,
  });
  const sanitized = skipAssistantMessage ? { blocks: rawBlocks, finalText: input.finalText } : sanitizeWorkTurnSilentSentinel(rawBlocks, input.finalText);
  const embed = buildWorkTurnEmbed(existing, input, clampedError, sanitized.blocks);

  const assistantMessageId = nanoid();
  const retention = skipAssistantMessage
    ? null
    : planWorkTurnMetaRetention(db, {
        channelId: input.channelId,
        existingMetaMessageIdsJson: existingRow.metaMessageIdsJson,
        assistantMessageId,
        hasPrunableMeta: embed.blocks.length > 0 || embed.usage !== undefined,
        now,
      });

  const metaUpdate = buildWorkTurnSettlementMetaUpdate(db, input, {
    activeCondition: sql`${workThreadMeta.activeTurnId} = ${input.turnId}`,
    clampedError,
    now,
    metaMessageIdsJsonSql: retention?.metaMessageIdsJsonSql,
    recordSilentSettled: skipAssistantMessage,
  });

  const projectUpdate = existing.projectId && existing.activeTurnId === input.turnId && input.gitBranch !== undefined
    ? [
        db
          .update(workProject)
          .set({ gitBranch: input.gitBranch, updatedAt: now })
          .where(eq(workProject.id, existing.projectId)),
      ]
    : [];

  let message: NonNullable<Awaited<ReturnType<typeof createMessage>>> | null = null;
  let refreshed: WorkThreadRecord;
  if (skipAssistantMessage) {
    refreshed =
      (await runWorkThreadUpdateAndReload(
        db,
        [metaUpdate, ...projectUpdate],
        eq(workThreadMeta.channelId, input.channelId),
      )) ?? existing;
  } else {
    try {
      message = (await createAssistantWorkMessageWithAttachmentFallback(db, {
        id: assistantMessageId,
        authorId: existing.ownerUserId,
        authorKind: "bot",
        attachmentUploadScope: "work_thread",
        channelId: input.channelId,
        content: sanitized.finalText,
        type: "default",
        embeds: JSON.stringify([embed]),
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        clientNonce,
        skipAuthorWatermark: true,
        includeAuthorProfile: true,
        extraStatements: [metaUpdate, ...projectUpdate, ...(retention?.pruneStatements ?? [])],
      }))!;
    } catch (error) {
      const winner = await getMessageByAuthorAndNonce(db, existing.ownerUserId, clientNonce);
      if (winner) {
        const afterRace = (await getWorkThreadByChannelId(db, input.channelId)) ?? existing;
        return { isDuplicate: true, messageId: winner.id, seq: winner.seq, thread: afterRace };
      }
      throw error;
    }
    refreshed = (await getWorkThreadByChannelId(db, input.channelId)) ?? existing;
  }
  return {
    isDuplicate: false,
    message,
    thread: refreshed,
    wasWaitingInput: existing.status === "waiting_input" && refreshed.status !== "waiting_input",
  };
}

export async function failWorkTurn(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    turnId: string;
    error: string | null;
    status?: "idle" | "failed";
    restore?: {
      runtime: string;
      model: string | null;
      effort: string | null;
      externalSessionId: string | null;
    };
  },
): Promise<WorkThreadRecord | null> {
  const now = new Date().toISOString();
  const clamped = input.error ? truncateUtf8(input.error, WORK_ERROR_MAX_LENGTH) : null;
  const updateStmt = db
    .update(workThreadMeta)
    .set({
      status: input.status ?? "failed",
      activeTurnId: null,
      lastError: clamped,
      ...(input.restore
        ? {
            runtime: input.restore.runtime,
            model: input.restore.model,
            effort: input.restore.effort,
            externalSessionId: input.restore.externalSessionId,
          }
        : {}),
      updatedAt: now,
    })
    .where(
      and(
        eq(workThreadMeta.channelId, input.channelId),
        eq(workThreadMeta.ownerUserId, input.ownerUserId),
        eq(workThreadMeta.activeTurnId, input.turnId),
      ),
    );
  const selectQuery = selectWorkThreadJoined(db)
    .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId)))
    .limit(1);
  const [, rows] = (await runBatchDynamic(db, [updateStmt, selectQuery])) as [unknown, Awaited<typeof selectQuery>];
  const row = rows[0];
  return row ? toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }) : null;
}

export async function enqueueWorkPrompt(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    item: WorkQueuedPrompt;
  },
): Promise<{ ok: true; thread: WorkThreadRecord } | { ok: false; reason: "not_found" | "queue_full" | "not_busy" | "conflict" }> {
  for (let attempt = 0; attempt < MAX_QUEUE_CAS_ATTEMPTS; attempt += 1) {
    const rows = await db
      .select({
        status: workThreadMeta.status,
        queuedJson: workThreadMeta.queuedJson,
        name: communityChannel.name,
        lastMessageAt: communityChannel.lastMessageAt,
      })
      .from(workThreadMeta)
      .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
      .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId)))
      .limit(1);
    const row = rows[0];
    if (!row) return { ok: false, reason: "not_found" };
    if (row.status !== "running" && row.status !== "waiting_input") {
      return { ok: false, reason: "not_busy" };
    }
    const current = parseQueuedPrompts(row.queuedJson);
    if (current.length >= WORK_THREAD_MAX_QUEUED_PROMPTS) {
      return { ok: false, reason: "queue_full" };
    }
    const next = [...current, input.item];
    const now = new Date().toISOString();
    const updated = await db
      .update(workThreadMeta)
      .set({ queuedJson: JSON.stringify(next), updatedAt: now })
      .where(
        and(
          eq(workThreadMeta.channelId, input.channelId),
          eq(workThreadMeta.ownerUserId, input.ownerUserId),
          inArray(workThreadMeta.status, ["running", "waiting_input"]),
          queuedJsonMatches(row.queuedJson),
        ),
      )
      .returning();
    if (updated[0]) {
      return { ok: true, thread: toWorkThreadRecord(updated[0], { name: row.name, lastMessageAt: row.lastMessageAt }) };
    }
  }
  const latest = await getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
  if (!latest) return { ok: false, reason: "not_found" };
  if (latest.status !== "running" && latest.status !== "waiting_input") return { ok: false, reason: "not_busy" };
  return { ok: false, reason: "conflict" };
}

export async function dequeueWorkPrompt(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    queueId: string;
  },
): Promise<WorkThreadRecord | null> {
  for (let attempt = 0; attempt < MAX_QUEUE_CAS_ATTEMPTS; attempt += 1) {
    const rows = await selectWorkThreadJoined(db)
      .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const current = parseQueuedPrompts(row.meta.queuedJson);
    const next = current.filter((item) => item.id !== input.queueId);
    if (next.length === current.length) {
      return toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt });
    }
    const now = new Date().toISOString();
    const updated = await db
      .update(workThreadMeta)
      .set({ queuedJson: next.length > 0 ? JSON.stringify(next) : null, updatedAt: now })
      .where(
        and(
          eq(workThreadMeta.channelId, input.channelId),
          eq(workThreadMeta.ownerUserId, input.ownerUserId),
          queuedJsonMatches(row.meta.queuedJson),
        ),
      )
      .returning();
    if (updated[0]) {
      return toWorkThreadRecord(updated[0], { name: row.name, lastMessageAt: row.lastMessageAt });
    }
  }
  return getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
}

export async function popAndStartQueuedWorkTurn(
  db: Database,
  input: {
    channelId: string;
    machineId: string;
    turnId: string;
  },
): Promise<{
  thread: WorkThreadRecord;
  prompt: WorkQueuedPrompt;
  message: NonNullable<Awaited<ReturnType<typeof createMessage>>>;
} | null> {
  let claimedOwnerUserId: string | null = null;
  let head: WorkQueuedPrompt | null = null;

  for (let attempt = 0; attempt < MAX_QUEUE_CAS_ATTEMPTS; attempt += 1) {
    const rows = await db
      .select({
        ownerUserId: workThreadMeta.ownerUserId,
        machineId: workThreadMeta.machineId,
        status: workThreadMeta.status,
        archivedAt: workThreadMeta.archivedAt,
        queuedJson: workThreadMeta.queuedJson,
      })
      .from(workThreadMeta)
      .where(eq(workThreadMeta.channelId, input.channelId))
      .limit(1);
    const row = rows[0];
    if (!row || row.machineId !== input.machineId || row.status !== "idle" || row.archivedAt !== null) {
      return null;
    }
    const queue = parseQueuedPrompts(row.queuedJson);
    const first = queue[0];
    if (!first) return null;
    const rest = queue.slice(1);
    const now = new Date().toISOString();
    const claimed = await db
      .update(workThreadMeta)
      .set({
        status: "running",
        activeTurnId: input.turnId,
        lastError: null,
        queuedJson: rest.length > 0 ? JSON.stringify(rest) : null,
        updatedAt: now,
      })
      .where(
        and(
          eq(workThreadMeta.channelId, input.channelId),
          eq(workThreadMeta.machineId, input.machineId),
          eq(workThreadMeta.status, "idle"),
          isNull(workThreadMeta.archivedAt),
          queuedJsonMatches(row.queuedJson),
        ),
      )
      .returning({ channelId: workThreadMeta.channelId });
    if (claimed.length > 0) {
      claimedOwnerUserId = row.ownerUserId;
      head = first;
      break;
    }
  }
  if (!claimedOwnerUserId || !head) return null;

  const failQueuedPersist = () => failWorkTurn(db, {
    channelId: input.channelId,
    ownerUserId: claimedOwnerUserId!,
    turnId: input.turnId,
    status: "failed",
    error: "Failed to persist queued prompt",
  });
  let message: Awaited<ReturnType<typeof createMessage>>;
  try {
    message = await createMessage(db, {
      authorId: claimedOwnerUserId,
      authorKind: "human",
      channelId: input.channelId,
      content: head.content,
      type: "default",
      clientNonce: `srv:work-queue:${head.id}`,
      skipAuthorWatermark: true,
      includeAuthorProfile: true,
      ...(head.attachments?.length ? { attachmentIds: head.attachments.map((a) => a.id) } : {}),
    });
  } catch (error) {
    await failQueuedPersist();
    throw error;
  }
  if (!message) {
    await failQueuedPersist();
    return null;
  }
  const refreshed = await getWorkThreadByChannelId(db, input.channelId);
  if (!refreshed) return null;
  return { thread: refreshed, prompt: head, message };
}

export async function reconcileMachineWorkThreads(
  db: Database,
  input: {
    machineId: string;
    activeTurns: ReadonlyArray<{ channelId: string; turnId: string; waiting?: boolean }>;
    reason: string;
  },
): Promise<{
  reconciledFailed: WorkThreadRecord[];
  reconciledActive: WorkThreadRecord[];
  attentionChangedChannelIds: string[];
}> {
  const now = new Date().toISOString();
  const clamped = truncateUtf8(input.reason, WORK_ERROR_MAX_LENGTH);
  const activeByChannel = new Map(input.activeTurns.map((t) => [t.channelId, t]));
  const rows = await db
    .select({
      channelId: workThreadMeta.channelId,
      ownerUserId: workThreadMeta.ownerUserId,
      activeTurnId: workThreadMeta.activeTurnId,
      status: workThreadMeta.status,
    })
    .from(workThreadMeta)
    .where(
      and(
        eq(workThreadMeta.machineId, input.machineId),
        inArray(workThreadMeta.status, ["running", "waiting_input"]),
      ),
    );
  const reconciledFailed: WorkThreadRecord[] = [];
  const reconciledActive: WorkThreadRecord[] = [];
  const attentionChangedChannelIds: string[] = [];
  if (rows.length === 0) {
    return { reconciledFailed, reconciledActive, attentionChangedChannelIds };
  }

  const activeChannelIds: string[] = [];
  const activeUpdateStatements: BatchItem<"sqlite">[] = [];
  const failedCandidates: Array<(typeof rows)[number]> = [];
  const failedUpdateStatements: BatchItem<"sqlite">[] = [];

  for (const row of rows) {
    const reported = activeByChannel.get(row.channelId);
    if (reported && row.activeTurnId && reported.turnId === row.activeTurnId) {
      const desired = reported.waiting ? "waiting_input" : "running";
      if (row.status !== desired) {
        activeUpdateStatements.push(
          db
            .update(workThreadMeta)
            .set({ status: desired, updatedAt: now })
            .where(
              and(
                eq(workThreadMeta.channelId, row.channelId),
                eq(workThreadMeta.machineId, input.machineId),
                eq(workThreadMeta.activeTurnId, row.activeTurnId),
              ),
            ),
        );
        if (row.status === "waiting_input" || desired === "waiting_input") {
          attentionChangedChannelIds.push(row.channelId);
        }
      }
      activeChannelIds.push(row.channelId);
      continue;
    }
    failedCandidates.push(row);
    failedUpdateStatements.push(
      db
        .update(workThreadMeta)
        .set({
          status: "failed",
          activeTurnId: null,
          lastError: clamped,
          updatedAt: now,
        })
        .where(
          and(
            eq(workThreadMeta.channelId, row.channelId),
            eq(workThreadMeta.machineId, input.machineId),
            inArray(workThreadMeta.status, ["running", "waiting_input"]),
            row.activeTurnId ? eq(workThreadMeta.activeTurnId, row.activeTurnId) : isNull(workThreadMeta.activeTurnId),
          ),
        )
        .returning({ channelId: workThreadMeta.channelId }),
    );
  }

  const allUpdateStatements = [...activeUpdateStatements, ...failedUpdateStatements];
  const updateResults = allUpdateStatements.length > 0
    ? await runBatchDynamic(db, allUpdateStatements)
    : [];

  const failedChannelIds: string[] = [];
  for (let i = 0; i < failedCandidates.length; i += 1) {
    const row = failedCandidates[i]!;
    const updated = updateResults[activeUpdateStatements.length + i] as Array<{ channelId: string }> | undefined;
    if (updated && updated.length > 0) {
      if (row.status === "waiting_input") {
        attentionChangedChannelIds.push(row.channelId);
      }
      failedChannelIds.push(row.channelId);
    }
  }

  const idsToReload = [...new Set([...activeChannelIds, ...failedChannelIds])];
  if (idsToReload.length === 0) {
    return { reconciledFailed, reconciledActive, attentionChangedChannelIds };
  }
  const reloadedRows = await selectWorkThreadJoined(db).where(
    inArray(workThreadMeta.channelId, jsonTextSet(db, idsToReload)),
  );
  const threadById = new Map(
    reloadedRows.map((row) => [
      row.meta.channelId,
      toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }),
    ]),
  );
  for (const id of activeChannelIds) {
    const thread = threadById.get(id);
    if (thread) reconciledActive.push(thread);
  }
  for (const id of failedChannelIds) {
    const thread = threadById.get(id);
    if (thread) reconciledFailed.push(thread);
  }
  return { reconciledFailed, reconciledActive, attentionChangedChannelIds };
}

export {
  MAX_CONSECUTIVE_BOT_WORK_TURNS,
  autoArchiveInactiveWorkThread,
  buildEnrollOwnerBotStatements,
  countConsecutiveBotWorkTurnsSinceLastHuman,
  enrollAndExtractOwnerBotMentions,
  listAccessibleWorkThreadsForUser,
  listActiveOwnerBotsForWorkThread,
  listExistingWorkThreadChannelIds,
  listExpiredArchivedWorkThreads,
  listInactiveWorkThreadsForAutoArchive,
  listWorkThreadAllNotifyBotIds,
  resolveActiveOwnerBotMentionsForWorkThread,
  resolveWorkThreadAllowedCreatorId,
  type ActiveOwnerBotIdentity,
} from "./work-thread-channel";
export {
  reconcileUnsyncedLocalWorkTurn,
  type ReconcileUnsyncedLocalWorkTurnInput,
  type ReconcileUnsyncedLocalWorkTurnResult,
  type WorkThreadRecord,
} from "./work-thread-local-sync";
export {
  buildAttentionWorkThreadsQuery,
  getFirstWorkTurnMessageAfterSeq,
  listActiveWorkThreadChannelIdsForOwner,
  listAttentionWorkThreadsForOwner,
  listRunningWorkThreadsForOwner,
  mapAttentionWorkThreadRows,
  type RawAttentionWorkThreadRow,
} from "./work-thread-attention";
