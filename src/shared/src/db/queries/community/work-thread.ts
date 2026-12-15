import { and, desc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import { communityAttachment, communityChannel, communityChannelMember, communityMention, communityMessage, communityMessageAttachment, communityNotificationSetting } from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import { workProject, workThreadMeta } from "../../work-threads-schema";
import { extractMentionedUserIds } from "../../../lib/community-mentions";
import { isUniqueConstraintError } from "../../../lib/db-errors";
import { formatHandle } from "../../../lib/discriminator";
import { MENTION_KIND } from "../../../constants/community";
import {
  WORK_ERROR_MAX_LENGTH,
  WORK_THREAD_MAX_QUEUED_PROMPTS,
  WORK_TURN_NONCE_PREFIX,
  clampWorkTurnEmbed,
  hasWorkTurnEmbed,
  stripWorkTurnBlocksDetails,
  truncateUtf8,
  type WorkQueuedPrompt,
  type WorkSessionUsage,
  type WorkThreadSummary,
  type WorkTurnBlock,
  type WorkTurnEmbed,
  type WorkTurnTerminalStatus,
} from "../../../community/work-threads";
import { generateGroupDmId } from "./group-dm";
import { createMessage, getMessageByAuthorAndNonce } from "./message";
import {
  createAssistantWorkMessageWithAttachmentFallback,
  getWorkThreadForOwner,
  getWorkThreadMessageForRetry,
  listFailedWorkTurnMessagesAfterSeq,
  parseQueuedPrompts,
  resolveOwnedWorkAttachmentIds,
  startWorkTurn,
  toWorkThreadRecord,
  type RetryableWorkThreadMessageRow,
  type StartWorkTurnPrevious,
  type StartWorkTurnResult,
  type WorkThreadRecord,
} from "./work-thread-local-sync";
import { planWorkTurnMetaRetention } from "./work-thread-meta-retention";
import { buildAccumulateTotalUsageSql } from "./work-thread-usage";

const MAX_QUEUE_CAS_ATTEMPTS = 3;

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
  const { ownerUserId: _owner, ...summary } = record;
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

function selectWorkThreadJoined(db: Database) {
  return db
    .select({
      meta: workThreadMeta,
      name: communityChannel.name,
      lastMessageAt: communityChannel.lastMessageAt,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId));
}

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
          hasUnread: 0,
        }),
        db.insert(workThreadMeta).values({
          channelId: candidateId,
          ownerUserId,
          projectId: input.projectId ?? null,
          machineId: input.machineId ?? null,
          cwd: input.cwd ?? null,
          gitBranch: input.gitBranch ?? null,
          runtime: input.runtime,
          model: input.model ?? null,
          effort: input.effort ?? null,
          externalSessionId: null,
          status: "idle",
          activeTurnId: null,
          lastError: null,
          pinnedAt: null,
          archivedAt: null,
          queuedJson: null,
          lastUsageJson: null,
          totalUsageJson: null,
          metaMessageIdsJson: "[]",
          createdAt: now,
          updatedAt: now,
        }),
      ]);
      channelId = candidateId;
      break;
    } catch (error) {
      if (!isUniqueConstraintError(error) || attempt === 4) throw error;
    }
  }

  return {
    channelId,
    ownerUserId,
    title,
    projectId: input.projectId ?? null,
    machineId: input.machineId ?? null,
    cwd: input.cwd ?? null,
    gitBranch: input.gitBranch ?? null,
    runtime: input.runtime,
    model: input.model ?? null,
    effort: input.effort ?? null,
    externalSessionId: null,
    status: "idle",
    activeTurnId: null,
    lastError: null,
    pinnedAt: null,
    archivedAt: null,
    queuedPrompts: [],
    lastUsage: null,
    totalUsage: null,
    lastMessageAt: null,
    createdAt: now,
    updatedAt: now,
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
  const [prevRows, updatedRows] = await db.batch([
    db
      .select({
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
      .limit(1),
    db
      .update(workThreadMeta)
      .set({
        ...(patch.runtime !== undefined
          ? {
              runtime: patch.runtime,
              // Switching runtime invalidates the previous backend's native session id atomically in SQL.
              externalSessionId: sql`CASE WHEN ${workThreadMeta.runtime} != ${patch.runtime} THEN NULL ELSE ${workThreadMeta.externalSessionId} END`,
            }
          : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        ...(patch.pinned !== undefined ? { pinnedAt: patch.pinned ? now : null } : {}),
        ...(patch.archived !== undefined
          ? {
              archivedAt: patch.archived ? now : null,
              ...(patch.archived ? { queuedJson: null } : {}),
            }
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
                    exists(
                      db
                        .select({ id: communityChannel.id })
                        .from(communityChannel)
                        .where(
                          and(
                            eq(communityChannel.id, channelId),
                            isNull(communityChannel.lastMessageAt),
                            eq(communityChannel.messageCount, 0),
                          ),
                        ),
                    ),
                  )!,
                )!,
              ]
            : []),
        ),
      )
      .returning({ channelId: workThreadMeta.channelId }),
  ]);
  const prev = prevRows[0];
  if (!prev) return { ok: false, reason: "not_found" };
  if (updatedRows.length === 0) {
    const started =
      prev.externalSessionId !== null
      || prev.lastMessageAt !== null
      || prev.messageCount > 0;
    return { ok: false, reason: started ? "thread_started" : "turn_active" };
  }
  if (patch.title !== undefined) {
    await db
      .update(communityChannel)
      .set({ name: patch.title })
      .where(and(eq(communityChannel.id, channelId), eq(communityChannel.type, "work_thread")));
  }
  const thread = await getWorkThreadForOwner(db, ownerUserId, channelId);
  if (!thread) return { ok: false, reason: "not_found" };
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
  const stmts = [
    db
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
      .returning({ channelId: workThreadMeta.channelId }),
    ...(existing.projectId && input.gitBranch !== undefined
      ? [
          db
            .update(workProject)
            .set({ gitBranch: input.gitBranch, updatedAt: now })
            .where(and(eq(workProject.id, existing.projectId), activeTurnMatches)),
        ]
      : []),
  ];
  const results = (await db.batch(stmts as never)) as unknown as Array<Array<{ channelId: string }>>;
  if (!results[0] || results[0].length === 0) return null;
  return getWorkThreadByChannelId(db, input.channelId);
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
  const updated = await db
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
  if (updated.length === 0) return null;
  return getWorkThreadByChannelId(db, input.channelId);
}

export async function completeWorkTurn(
  db: Database,
  input: {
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
    requireActiveTurn?: boolean;
  },
): Promise<CompleteWorkTurnResult | null> {
  const existingRow = await selectWorkThreadRowByChannelId(db, input.channelId);
  if (!existingRow || existingRow.record.machineId !== input.machineId) return null;
  const existing = existingRow.record;

  const clientNonce = `${WORK_TURN_NONCE_PREFIX}${input.turnId}`;
  const prior = await getMessageByAuthorAndNonce(db, existing.ownerUserId, clientNonce);
  if (prior) {
    return { isDuplicate: true, messageId: prior.id, seq: prior.seq, thread: existing };
  }
  if (input.requireActiveTurn && existing.activeTurnId !== input.turnId) {
    return null;
  }

  const now = new Date().toISOString();
  const model = input.resolvedModel ?? existing.model;
  const effort = input.resolvedEffort ?? existing.effort;
  const clampedError = input.error ? truncateUtf8(input.error, WORK_ERROR_MAX_LENGTH) : null;
  const embed: WorkTurnEmbed = clampWorkTurnEmbed({
    kind: "work_turn",
    turnId: input.turnId,
    runtime: existing.runtime,
    model,
    effort,
    status: input.status,
    error: clampedError,
    ...(input.usage ? { usage: input.usage } : {}),
    ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
    blocks: stripWorkTurnBlocksDetails(input.blocks),
  });

  const attachmentIds = await resolveOwnedWorkAttachmentIds(db, existing.ownerUserId, input.attachmentIds);
  const hasVisibleWorkBlocks = embed.blocks.some(
    (block) => (block.kind !== "text" && block.kind !== "reasoning") || (block.kind === "text" && block.text.trim().length > 0),
  );
  const isSilentCompletedTurn =
    input.status === "completed"
    && !clampedError
    && !input.finalText.trim()
    && !hasVisibleWorkBlocks
    && attachmentIds.length === 0;

  const assistantMessageId = nanoid();
  const retention = isSilentCompletedTurn
    ? null
    : planWorkTurnMetaRetention(db, {
        channelId: input.channelId,
        existingMetaMessageIdsJson: existingRow.metaMessageIdsJson,
        assistantMessageId,
        hasPrunableMeta: embed.blocks.length > 0 || embed.usage !== undefined,
        now,
      });

  const metaUpdate = db
    .update(workThreadMeta)
    .set({
      ...(input.externalSessionId !== undefined
        ? { externalSessionId: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${input.externalSessionId} ELSE ${workThreadMeta.externalSessionId} END` }
        : {}),
      ...(input.resolvedModel !== undefined
        ? { model: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${input.resolvedModel} ELSE ${workThreadMeta.model} END` }
        : {}),
      ...(input.resolvedEffort !== undefined
        ? { effort: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${input.resolvedEffort} ELSE ${workThreadMeta.effort} END` }
        : {}),
      ...(input.gitBranch !== undefined
        ? { gitBranch: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${input.gitBranch} ELSE ${workThreadMeta.gitBranch} END` }
        : {}),
      ...(input.usage !== undefined
        ? {
            lastUsageJson: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${JSON.stringify(input.usage)} ELSE ${workThreadMeta.lastUsageJson} END`,
            totalUsageJson: buildAccumulateTotalUsageSql(workThreadMeta.totalUsageJson, input.turnId, input.usage),
          }
        : {}),
      ...(retention?.metaMessageIdsJsonSql ? { metaMessageIdsJson: retention.metaMessageIdsJsonSql } : {}),
      // Only transition active state when this turn is still the active turn.
      status: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${input.status === "failed" ? "failed" : "idle"} ELSE ${workThreadMeta.status} END`,
      activeTurnId: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN NULL ELSE ${workThreadMeta.activeTurnId} END`,
      lastError: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${clampedError} ELSE ${workThreadMeta.lastError} END`,
      updatedAt: now,
    })
    .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.machineId, input.machineId)));

  const projectUpdate = existing.projectId && existing.activeTurnId === input.turnId && input.gitBranch !== undefined
    ? [
        db
          .update(workProject)
          .set({ gitBranch: input.gitBranch, updatedAt: now })
          .where(eq(workProject.id, existing.projectId)),
      ]
    : [];

  if (isSilentCompletedTurn) {
    await runBatchDynamic(db, [metaUpdate, ...projectUpdate]);
    const refreshed = (await getWorkThreadByChannelId(db, input.channelId)) ?? existing;
    return {
      isDuplicate: false,
      message: null,
      thread: refreshed,
      wasWaitingInput: existing.status === "waiting_input" && refreshed.status !== "waiting_input",
    };
  }

  try {
    const message = await createAssistantWorkMessageWithAttachmentFallback(db, {
      id: assistantMessageId,
      authorId: existing.ownerUserId,
      authorKind: "bot",
      channelId: input.channelId,
      content: input.finalText,
      type: "default",
      embeds: JSON.stringify([embed]),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      clientNonce,
      skipAuthorWatermark: true,
      includeAuthorProfile: true,
      extraStatements: [metaUpdate, ...projectUpdate, ...(retention?.pruneStatements ?? [])],
    });
    const refreshed = (await getWorkThreadByChannelId(db, input.channelId)) ?? existing;
    return {
      isDuplicate: false,
      message: message!,
      thread: refreshed,
      wasWaitingInput: existing.status === "waiting_input" && refreshed.status !== "waiting_input",
    };
  } catch (error) {
    const winner = await getMessageByAuthorAndNonce(db, existing.ownerUserId, clientNonce);
    if (winner) {
      const refreshed = (await getWorkThreadByChannelId(db, input.channelId)) ?? existing;
      return { isDuplicate: true, messageId: winner.id, seq: winner.seq, thread: refreshed };
    }
    throw error;
  }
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
      })
      .from(workThreadMeta)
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
          row.queuedJson === null ? isNull(workThreadMeta.queuedJson) : eq(workThreadMeta.queuedJson, row.queuedJson),
        ),
      )
      .returning({ channelId: workThreadMeta.channelId });
    if (updated.length > 0) {
      const refreshed = await getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
      return refreshed ? { ok: true, thread: refreshed } : { ok: false, reason: "not_found" };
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
    const rows = await db
      .select({ queuedJson: workThreadMeta.queuedJson })
      .from(workThreadMeta)
      .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId)))
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const current = parseQueuedPrompts(row.queuedJson);
    const next = current.filter((item) => item.id !== input.queueId);
    if (next.length === current.length) {
      return getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
    }
    const now = new Date().toISOString();
    const updated = await db
      .update(workThreadMeta)
      .set({ queuedJson: next.length > 0 ? JSON.stringify(next) : null, updatedAt: now })
      .where(
        and(
          eq(workThreadMeta.channelId, input.channelId),
          eq(workThreadMeta.ownerUserId, input.ownerUserId),
          row.queuedJson === null ? isNull(workThreadMeta.queuedJson) : eq(workThreadMeta.queuedJson, row.queuedJson),
        ),
      )
      .returning({ channelId: workThreadMeta.channelId });
    if (updated.length > 0) {
      return getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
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
          row.queuedJson === null ? isNull(workThreadMeta.queuedJson) : eq(workThreadMeta.queuedJson, row.queuedJson),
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
    await failWorkTurn(db, {
      channelId: input.channelId,
      ownerUserId: claimedOwnerUserId,
      turnId: input.turnId,
      status: "failed",
      error: "Failed to persist queued prompt",
    });
    throw error;
  }
  if (!message) {
    await failWorkTurn(db, {
      channelId: input.channelId,
      ownerUserId: claimedOwnerUserId,
      turnId: input.turnId,
      status: "failed",
      error: "Failed to persist queued prompt",
    });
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

export async function getWorkThreadAttachmentById(
  db: Database,
  channelId: string,
  attachmentId: string,
) {
  const rows = await db
    .select({ attachment: communityAttachment })
    .from(communityAttachment)
    .innerJoin(communityMessageAttachment, eq(communityMessageAttachment.attachmentId, communityAttachment.id))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessageAttachment.messageId))
    .where(
      and(
        eq(communityAttachment.id, attachmentId),
        eq(communityMessage.channelId, channelId),
        isNull(communityMessage.deletedAt),
      ),
    )
    .limit(1);
  return rows[0]?.attachment ?? null;
}

export const MAX_CONSECUTIVE_BOT_WORK_TURNS = 3;

export interface ActiveOwnerBotIdentity {
  id: string;
  userId: string;
  name: string;
  discriminator: string;
}

export async function listActiveOwnerBotsForWorkThread(
  db: Database,
  ownerUserId: string,
): Promise<ActiveOwnerBotIdentity[]> {
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
    })
    .from(user)
    .innerJoin(
      communityBotBinding,
      and(eq(communityBotBinding.userId, user.id), eq(communityBotBinding.isActive, true)),
    )
    .where(and(eq(user.ownerUserId, ownerUserId), eq(user.isBot, true)));
  return rows.map((row) => ({
    id: row.id,
    userId: row.id,
    name: row.name,
    discriminator: row.discriminator,
  }));
}

export async function isActiveOwnerBot(
  db: Database,
  botUserId: string,
  ownerUserId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .innerJoin(
      communityBotBinding,
      and(eq(communityBotBinding.userId, user.id), eq(communityBotBinding.isActive, true)),
    )
    .where(and(eq(user.id, botUserId), eq(user.ownerUserId, ownerUserId), eq(user.isBot, true)))
    .limit(1);
  return rows.length > 0;
}

export async function enrollAndExtractOwnerBotMentions(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    content: string;
    messageId?: string;
    authorId?: string;
    ownerBots?: readonly ActiveOwnerBotIdentity[];
  },
): Promise<{
  mentionedBotUserIds: string[];
  ownerBots: ActiveOwnerBotIdentity[];
  ownerBotHandles: string[];
}> {
  const ownerBots = input.ownerBots
    ? [...input.ownerBots]
    : await listActiveOwnerBotsForWorkThread(db, input.ownerUserId);
  const ownerBotHandles = ownerBots.map((bot) => formatHandle(bot.name, bot.discriminator));
  if (ownerBots.length === 0 || !input.content.includes("@")) {
    return { mentionedBotUserIds: [], ownerBots, ownerBotHandles };
  }
  const rawIds = extractMentionedUserIds(input.content, ownerBots);
  const mentionedBotUserIds = [...new Set(rawIds)].filter((uid) => uid !== input.authorId);
  if (mentionedBotUserIds.length === 0) {
    return { mentionedBotUserIds: [], ownerBots, ownerBotHandles };
  }

  const statements: BatchItem<"sqlite">[] = [];
  for (const botUserId of mentionedBotUserIds) {
    statements.push(
      db
        .insert(communityChannelMember)
        .values({
          id: nanoid(),
          channelId: input.channelId,
          userId: botUserId,
          relation: "access",
          source: "added",
          addedBy: input.ownerUserId,
          addedAt: "",
        })
        .onConflictDoNothing(),
      db
        .insert(communityNotificationSetting)
        .values({
          id: nanoid(),
          userId: botUserId,
          serverId: null,
          channelId: input.channelId,
          level: "mentions",
        })
        .onConflictDoNothing(),
    );
    if (input.messageId) {
      statements.push(
        db
          .insert(communityMention)
          .values({
            messageId: input.messageId,
            userId: botUserId,
            kind: MENTION_KIND.MENTION,
          })
          .onConflictDoNothing(),
      );
    }
  }
  if (statements.length > 0) {
    await runBatchDynamic(db, statements);
  }
  return { mentionedBotUserIds, ownerBots, ownerBotHandles };
}

export async function listWorkThreadAllNotifyBotIds(
  db: Database,
  channelId: string,
  ownerUserId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .innerJoin(
      communityNotificationSetting,
      and(
        eq(communityNotificationSetting.channelId, communityChannelMember.channelId),
        eq(communityNotificationSetting.userId, communityChannelMember.userId),
      ),
    )
    .innerJoin(
      user,
      and(
        eq(user.id, communityChannelMember.userId),
        eq(user.isBot, true),
        eq(user.ownerUserId, ownerUserId),
        isNull(user.deletedAt),
      ),
    )
    .innerJoin(
      communityBotBinding,
      and(
        eq(communityBotBinding.userId, communityChannelMember.userId),
        eq(communityBotBinding.isActive, true),
      ),
    )
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.relation, "access"),
      eq(communityNotificationSetting.level, "all"),
    ));
  return rows.map((r) => r.userId);
}

export async function listAccessibleWorkThreadsForUser(
  db: Database,
  userId: string,
): Promise<Array<{ channelId: string; title: string; updatedAt: string }>> {
  const rows = await db
    .select({
      channelId: communityChannel.id,
      title: communityChannel.name,
      updatedAt: workThreadMeta.updatedAt,
    })
    .from(communityChannelMember)
    .innerJoin(
      communityChannel,
      and(
        eq(communityChannel.id, communityChannelMember.channelId),
        eq(communityChannel.type, "work_thread"),
      ),
    )
    .innerJoin(workThreadMeta, eq(workThreadMeta.channelId, communityChannel.id))
    .where(and(
      eq(communityChannelMember.userId, userId),
      eq(communityChannelMember.relation, "access"),
      isNull(workThreadMeta.archivedAt),
    ))
    .orderBy(desc(workThreadMeta.updatedAt));
  return rows;
}

function isWorkTurnRow(row: { clientNonce: string | null; embeds: string | null }): boolean {
  if (row.clientNonce?.startsWith(WORK_TURN_NONCE_PREFIX)) return true;
  if (!row.embeds) return false;
  try {
    const parsed = JSON.parse(row.embeds) as unknown;
    return Array.isArray(parsed) && hasWorkTurnEmbed(parsed);
  } catch {
    return false;
  }
}

export async function countConsecutiveBotWorkTurnsSinceLastHuman(
  db: Database,
  channelId: string,
): Promise<number> {
  const rows = await db
    .select({
      clientNonce: communityMessage.clientNonce,
      embeds: communityMessage.embeds,
      authorIsBot: user.isBot,
    })
    .from(communityMessage)
    .leftJoin(user, eq(user.id, communityMessage.authorId))
    .where(and(eq(communityMessage.channelId, channelId), isNull(communityMessage.deletedAt)))
    .orderBy(desc(communityMessage.seq))
    .limit(20);

  let workTurns = 0;
  for (const row of rows) {
    if (isWorkTurnRow(row)) {
      workTurns += 1;
      continue;
    }
    if (!row.authorIsBot) {
      break;
    }
  }
  return workTurns;
}

export async function listExistingWorkThreadChannelIds(
  db: Database,
  machineId: string,
  channelIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(channelIds.filter(Boolean))];
  if (unique.length === 0) return new Set();
  const rows = await db
    .select({
      channelId: workThreadMeta.channelId,
      machineId: workThreadMeta.machineId,
    })
    .from(workThreadMeta)
    .where(inArray(workThreadMeta.channelId, jsonTextSet(db, unique)));
  return new Set(rows.filter((r) => r.machineId === machineId).map((r) => r.channelId));
}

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
  mapAttentionWorkThreadRows,
  type RawAttentionWorkThreadRow,
} from "./work-thread-attention";
