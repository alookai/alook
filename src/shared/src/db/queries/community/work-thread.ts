import { and, desc, eq, exists, inArray, isNotNull, isNull, notExists, or, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { communityAttachment, communityChannel, communityChannelMember, communityMessage, communityMessageAttachment } from "../../community-schema";
import { workProject, workThreadMeta } from "../../work-threads-schema";
import {
  WORK_ERROR_MAX_LENGTH,
  WORK_THREAD_MAX_QUEUED_PROMPTS,
  WORK_TURN_NONCE_PREFIX,
  clampWorkTurnEmbed,
  truncateUtf8,
  type WorkQueuedPrompt,
  type WorkSessionUsage,
  type WorkThreadSummary,
  type WorkTurnBlock,
  type WorkTurnEmbed,
  type WorkTurnTerminalStatus,
} from "../../../community/work-threads";
import { createMessage, getMessageByAuthorAndNonce } from "./message";
import { parseQueuedPrompts, toWorkThreadRecord, type WorkThreadRecord } from "./work-thread-local-sync";
import { planWorkTurnMetaRetention } from "./work-thread-meta-retention";
import { buildAccumulateTotalUsageSql } from "./work-thread-usage";

const MAX_QUEUE_CAS_ATTEMPTS = 3;

export type CompleteWorkTurnResult =
  | {
      isDuplicate: false;
      message: NonNullable<Awaited<ReturnType<typeof createMessage>>>;
      thread: WorkThreadRecord;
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

export async function listWorkThreadsForOwner(
  db: Database,
  ownerUserId: string,
  opts?: { includeArchived?: boolean },
): Promise<WorkThreadSummary[]> {
  const rows = await db
    .select({
      meta: workThreadMeta,
      name: communityChannel.name,
      lastMessageAt: communityChannel.lastMessageAt,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .where(
      opts?.includeArchived
        ? eq(workThreadMeta.ownerUserId, ownerUserId)
        : and(eq(workThreadMeta.ownerUserId, ownerUserId), isNull(workThreadMeta.archivedAt)),
    )
    .orderBy(desc(workThreadMeta.updatedAt));
  return rows.map((row) => toWorkThreadSummary(toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt })));
}

export async function getWorkThreadForOwner(
  db: Database,
  ownerUserId: string,
  channelId: string,
): Promise<WorkThreadRecord | null> {
  const rows = await db
    .select({
      meta: workThreadMeta,
      name: communityChannel.name,
      lastMessageAt: communityChannel.lastMessageAt,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .where(and(eq(workThreadMeta.channelId, channelId), eq(workThreadMeta.ownerUserId, ownerUserId)))
    .limit(1);
  const row = rows[0];
  return row ? toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }) : null;
}

async function selectWorkThreadRowByChannelId(
  db: Database,
  channelId: string,
): Promise<{ record: WorkThreadRecord; metaMessageIdsJson: string } | null> {
  const rows = await db
    .select({
      meta: workThreadMeta,
      name: communityChannel.name,
      lastMessageAt: communityChannel.lastMessageAt,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .where(eq(workThreadMeta.channelId, channelId))
    .limit(1);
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
  const channelId = nanoid();
  const now = new Date().toISOString();
  const title = input.title?.trim() ?? "";

  await db.batch([
    db.insert(communityChannel).values({
      id: channelId,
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
      channelId,
      userId: ownerUserId,
      relation: "access",
      source: "added",
      addedBy: ownerUserId,
      addedAt: now,
      hasUnread: 0,
    }),
    db.insert(workThreadMeta).values({
      channelId,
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

export interface StartWorkTurnPrevious {
  status: "idle" | "failed";
  lastError: string | null;
  runtime: string;
  model: string | null;
  effort: string | null;
  externalSessionId: string | null;
}

export interface StartWorkTurnResult {
  thread: WorkThreadRecord;
  previous: StartWorkTurnPrevious;
}

export async function startWorkTurn(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    turnId: string;
    runtime?: string;
    model?: string | null;
    effort?: string | null;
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
  const [prevRows, claimed] = await db.batch([
    db
      .select({
        status: workThreadMeta.status,
        lastError: workThreadMeta.lastError,
        runtime: workThreadMeta.runtime,
        model: workThreadMeta.model,
        effort: workThreadMeta.effort,
        externalSessionId: workThreadMeta.externalSessionId,
      })
      .from(workThreadMeta)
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
          sql`${workThreadMeta.status} NOT IN ('running', 'waiting_input')`,
          turnNotCompleted,
        ),
      )
      .returning({ channelId: workThreadMeta.channelId }),
  ]);
  const prev = prevRows[0];
  if (!prev || claimed.length === 0) return null;
  const thread = await getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
  if (!thread) return null;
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
    blocks: input.blocks,
  });

  const assistantMessageId = nanoid();
  const retention = planWorkTurnMetaRetention(db, {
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
      ...(retention.metaMessageIdsJsonSql ? { metaMessageIdsJson: retention.metaMessageIdsJsonSql } : {}),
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

  const attachmentIds = [...new Set((input.attachmentIds ?? []).map((id) => id.trim()).filter(Boolean))].slice(0, 10);

  try {
    const message = await createMessage(db, {
      id: assistantMessageId,
      authorId: existing.ownerUserId,
      authorKind: "bot",
      channelId: input.channelId,
      content: input.finalText,
      type: "default",
      embeds: JSON.stringify([embed]),
      ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
      clientNonce,
      includeAuthorProfile: true,
      extraStatements: [metaUpdate, ...projectUpdate, ...retention.pruneStatements],
    });
    const refreshed = (await getWorkThreadByChannelId(db, input.channelId)) ?? existing;
    return { isDuplicate: false, message: message!, thread: refreshed };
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
  await db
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
  return getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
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
  for (const row of rows) {
    const reported = activeByChannel.get(row.channelId);
    if (reported && row.activeTurnId && reported.turnId === row.activeTurnId) {
      const desired = reported.waiting ? "waiting_input" : "running";
      if (row.status !== desired) {
        await db
          .update(workThreadMeta)
          .set({ status: desired, updatedAt: now })
          .where(
            and(
              eq(workThreadMeta.channelId, row.channelId),
              eq(workThreadMeta.machineId, input.machineId),
              eq(workThreadMeta.activeTurnId, row.activeTurnId),
            ),
          );
      }
      const thread = await getWorkThreadByChannelId(db, row.channelId);
      if (thread) reconciledActive.push(thread);
      continue;
    }
    const updated = await db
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
      .returning({ channelId: workThreadMeta.channelId });
    if (updated.length > 0) {
      const thread = await getWorkThreadByChannelId(db, row.channelId);
      if (thread) reconciledFailed.push(thread);
    }
  }
  return { reconciledFailed, reconciledActive };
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

export {
  reconcileUnsyncedLocalWorkTurn,
  type ReconcileUnsyncedLocalWorkTurnInput,
  type ReconcileUnsyncedLocalWorkTurnResult,
  type WorkThreadRecord,
} from "./work-thread-local-sync";
