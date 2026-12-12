import { and, desc, eq, exists, inArray, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { communityAttachment, communityChannel, communityChannelMember, communityMessage, communityMessageAttachment } from "../../community-schema";
import { communityMachine } from "../../community-machine-schema";
import { workProject, workThreadMeta, type WorkProjectRow, type WorkThreadMetaRow } from "../../work-threads-schema";
import {
  WORK_ERROR_MAX_LENGTH,
  WORK_THREAD_MAX_QUEUED_PROMPTS,
  WORK_TURN_NONCE_PREFIX,
  WorkQueuedPromptSchema,
  WorkSessionUsageSchema,
  clampWorkTurnEmbed,
  truncateUtf8,
  type WorkProjectSummary,
  type WorkQueuedPrompt,
  type WorkSessionUsage,
  type WorkThreadSummary,
  type WorkTurnBlock,
  type WorkTurnEmbed,
  type WorkTurnTerminalStatus,
} from "../../../community/work-threads";
import { createMessage, getMessageByAuthorAndNonce } from "./message";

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

export interface WorkThreadRecord extends WorkThreadSummary {
  ownerUserId: string;
  externalSessionId: string | null;
}

export function toWorkProjectSummary(row: WorkProjectRow): WorkProjectSummary {
  return {
    id: row.id,
    machineId: row.machineId,
    name: row.name,
    cwd: row.cwd,
    gitBranch: row.gitBranch,
    defaultRuntime: row.defaultRuntime,
    defaultModel: row.defaultModel,
    defaultEffort: row.defaultEffort,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function parseQueuedPrompts(raw: string | null | undefined): WorkQueuedPrompt[] {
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

function parseSessionUsage(raw: string | null | undefined): WorkSessionUsage | null {
  if (!raw) return null;
  try {
    const res = WorkSessionUsageSchema.safeParse(JSON.parse(raw));
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

function toWorkThreadRecord(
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
    lastMessageAt: channel.lastMessageAt,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

export function toWorkThreadSummary(record: WorkThreadRecord): WorkThreadSummary {
  const { ownerUserId: _owner, ...summary } = record;
  return {
    ...summary,
    externalSessionId: record.externalSessionId ?? null,
  };
}

export async function listWorkProjectsForOwner(db: Database, ownerUserId: string): Promise<WorkProjectSummary[]> {
  const rows = await db
    .select()
    .from(workProject)
    .where(eq(workProject.ownerUserId, ownerUserId))
    .orderBy(desc(workProject.updatedAt));
  return rows.map(toWorkProjectSummary);
}

export async function getWorkProjectForOwner(
  db: Database,
  ownerUserId: string,
  projectId: string,
): Promise<WorkProjectSummary | null> {
  const rows = await db
    .select()
    .from(workProject)
    .where(and(eq(workProject.id, projectId), eq(workProject.ownerUserId, ownerUserId)))
    .limit(1);
  return rows[0] ? toWorkProjectSummary(rows[0]) : null;
}

export async function upsertWorkProject(
  db: Database,
  ownerUserId: string,
  input: {
    machineId: string;
    name: string;
    cwd: string;
    gitBranch?: string | null;
    defaultRuntime?: string | null;
    defaultModel?: string | null;
    defaultEffort?: string | null;
  },
): Promise<WorkProjectSummary> {
  const now = new Date().toISOString();
  const [row] = await db
    .insert(workProject)
    .values({
      id: nanoid(),
      ownerUserId,
      machineId: input.machineId,
      name: input.name,
      cwd: input.cwd,
      gitBranch: input.gitBranch ?? null,
      defaultRuntime: input.defaultRuntime ?? null,
      defaultModel: input.defaultModel ?? null,
      defaultEffort: input.defaultEffort ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [workProject.ownerUserId, workProject.machineId, workProject.cwd],
      targetWhere: sql`${workProject.machineId} IS NOT NULL`,
      set: {
        name: input.name,
        ...(input.gitBranch !== undefined ? { gitBranch: input.gitBranch } : {}),
        ...(input.defaultRuntime !== undefined ? { defaultRuntime: input.defaultRuntime } : {}),
        ...(input.defaultModel !== undefined ? { defaultModel: input.defaultModel } : {}),
        ...(input.defaultEffort !== undefined ? { defaultEffort: input.defaultEffort } : {}),
        updatedAt: now,
      },
    })
    .returning();
  return toWorkProjectSummary(row!);
}

export async function updateWorkProject(
  db: Database,
  ownerUserId: string,
  projectId: string,
  patch: {
    name?: string;
    gitBranch?: string | null;
    defaultRuntime?: string | null;
    defaultModel?: string | null;
    defaultEffort?: string | null;
  },
): Promise<WorkProjectSummary | null> {
  const now = new Date().toISOString();
  const [updated] = await db
    .update(workProject)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.gitBranch !== undefined ? { gitBranch: patch.gitBranch } : {}),
      ...(patch.defaultRuntime !== undefined ? { defaultRuntime: patch.defaultRuntime } : {}),
      ...(patch.defaultModel !== undefined ? { defaultModel: patch.defaultModel } : {}),
      ...(patch.defaultEffort !== undefined ? { defaultEffort: patch.defaultEffort } : {}),
      updatedAt: now,
    })
    .where(and(eq(workProject.id, projectId), eq(workProject.ownerUserId, ownerUserId)))
    .returning();
  return updated ? toWorkProjectSummary(updated) : null;
}

export async function deleteWorkProject(db: Database, ownerUserId: string, projectId: string): Promise<boolean> {
  const rows = await db
    .delete(workProject)
    .where(and(eq(workProject.id, projectId), eq(workProject.ownerUserId, ownerUserId)))
    .returning({ id: workProject.id });
  return rows.length > 0;
}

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

export async function getWorkThreadByChannelId(db: Database, channelId: string): Promise<WorkThreadRecord | null> {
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
  return row ? toWorkThreadRecord(row.meta, { name: row.name, lastMessageAt: row.lastMessageAt }) : null;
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
    lastMessageAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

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
): Promise<WorkThreadRecord | null> {
  const existing = await getWorkThreadForOwner(db, ownerUserId, channelId);
  if (!existing) return null;
  const now = new Date().toISOString();
  const stmts = [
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
        ...(patch.archived !== undefined ? { archivedAt: patch.archived ? now : null } : {}),
        updatedAt: now,
      })
      .where(and(eq(workThreadMeta.channelId, channelId), eq(workThreadMeta.ownerUserId, ownerUserId))),
    ...(patch.title !== undefined
      ? [
          db
            .update(communityChannel)
            .set({ name: patch.title })
            .where(and(eq(communityChannel.id, channelId), eq(communityChannel.type, "work_thread"))),
        ]
      : []),
  ];
  await db.batch(stmts as never);
  return getWorkThreadForOwner(db, ownerUserId, channelId);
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
    error?: string;
    requireActiveTurn?: boolean;
  },
): Promise<CompleteWorkTurnResult | null> {
  const existing = await getWorkThreadByChannelId(db, input.channelId);
  if (!existing || existing.machineId !== input.machineId) return null;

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
    blocks: input.blocks,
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
        ? { lastUsageJson: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${JSON.stringify(input.usage)} ELSE ${workThreadMeta.lastUsageJson} END` }
        : {}),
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

  try {
    const message = await createMessage(db, {
      authorId: existing.ownerUserId,
      authorKind: "bot",
      channelId: input.channelId,
      content: input.finalText,
      type: "default",
      embeds: JSON.stringify([embed]),
      clientNonce,
      includeAuthorProfile: true,
      extraStatements: [metaUpdate, ...projectUpdate],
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
): Promise<{ ok: true; thread: WorkThreadRecord } | { ok: false; reason: "not_found" | "queue_full" }> {
  const existing = await getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
  if (!existing) return { ok: false, reason: "not_found" };
  const current = existing.queuedPrompts ?? [];
  if (current.length >= WORK_THREAD_MAX_QUEUED_PROMPTS) return { ok: false, reason: "queue_full" };
  const next = [...current, input.item];
  const now = new Date().toISOString();
  await db
    .update(workThreadMeta)
    .set({ queuedJson: JSON.stringify(next), updatedAt: now })
    .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId)));
  const refreshed = await getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
  return refreshed ? { ok: true, thread: refreshed } : { ok: false, reason: "not_found" };
}

export async function dequeueWorkPrompt(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    queueId: string;
  },
): Promise<WorkThreadRecord | null> {
  const existing = await getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
  if (!existing) return null;
  const current = existing.queuedPrompts ?? [];
  const next = current.filter((item) => item.id !== input.queueId);
  const now = new Date().toISOString();
  await db
    .update(workThreadMeta)
    .set({ queuedJson: next.length > 0 ? JSON.stringify(next) : null, updatedAt: now })
    .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId)));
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
  const existing = await getWorkThreadByChannelId(db, input.channelId);
  if (!existing || existing.machineId !== input.machineId || existing.status !== "idle") return null;
  const queue = existing.queuedPrompts ?? [];
  const head = queue[0];
  if (!head) return null;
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
      ),
    )
    .returning({ channelId: workThreadMeta.channelId });
  if (claimed.length === 0) return null;

  const message = await createMessage(db, {
    authorId: existing.ownerUserId,
    authorKind: "human",
    channelId: input.channelId,
    content: head.content,
    type: "default",
    clientNonce: `srv:work-queue:${head.id}`,
    includeAuthorProfile: true,
    ...(head.attachments?.length ? { attachmentIds: head.attachments.map((a) => a.id) } : {}),
  });
  const refreshed = await getWorkThreadByChannelId(db, input.channelId);
  if (!message || !refreshed) return null;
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

export async function interruptRunningWorkThreadsForMachine(
  db: Database,
  machineId: string,
  reason: string,
): Promise<Array<{ channelId: string; ownerUserId: string; activeTurnId: string | null }>> {
  const now = new Date().toISOString();
  const clamped = truncateUtf8(reason, WORK_ERROR_MAX_LENGTH);
  const machineOffline = exists(
    db
      .select({ id: communityMachine.id })
      .from(communityMachine)
      .where(and(eq(communityMachine.id, machineId), eq(communityMachine.status, "offline"))),
  );
  const running = await db
    .select({
      channelId: workThreadMeta.channelId,
      ownerUserId: workThreadMeta.ownerUserId,
      activeTurnId: workThreadMeta.activeTurnId,
    })
    .from(workThreadMeta)
    .where(and(eq(workThreadMeta.machineId, machineId), inArray(workThreadMeta.status, ["running", "waiting_input"]), machineOffline));
  if (running.length === 0) return [];
  const interrupted: Array<{ channelId: string; ownerUserId: string; activeTurnId: string | null }> = [];
  for (const row of running) {
    if (!row.activeTurnId) continue;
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
          eq(workThreadMeta.machineId, machineId),
          eq(workThreadMeta.activeTurnId, row.activeTurnId),
          inArray(workThreadMeta.status, ["running", "waiting_input"]),
          machineOffline,
        ),
      )
      .returning({ channelId: workThreadMeta.channelId });
    if (updated.length > 0) interrupted.push(row);
  }
  return interrupted;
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
} from "./work-thread-local-sync";
