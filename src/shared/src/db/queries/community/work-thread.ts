import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { communityChannel, communityChannelMember } from "../../community-schema";
import { workProject, workThreadMeta, type WorkProjectRow, type WorkThreadMetaRow } from "../../work-threads-schema";
import {
  WORK_ERROR_MAX_LENGTH,
  WORK_TURN_NONCE_PREFIX,
  clampWorkTurnEmbed,
  truncateUtf8,
  type WorkProjectSummary,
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
    lastMessageAt: channel.lastMessageAt,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

export function toWorkThreadSummary(record: WorkThreadRecord): WorkThreadSummary {
  const { ownerUserId: _owner, externalSessionId: _session, ...summary } = record;
  return summary;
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
  const existing = await db
    .select()
    .from(workProject)
    .where(
      and(
        eq(workProject.ownerUserId, ownerUserId),
        eq(workProject.machineId, input.machineId),
        eq(workProject.cwd, input.cwd),
      ),
    )
    .limit(1);
  if (existing[0]) {
    const [updated] = await db
      .update(workProject)
      .set({
        name: input.name,
        ...(input.gitBranch !== undefined ? { gitBranch: input.gitBranch } : {}),
        ...(input.defaultRuntime !== undefined ? { defaultRuntime: input.defaultRuntime } : {}),
        ...(input.defaultModel !== undefined ? { defaultModel: input.defaultModel } : {}),
        ...(input.defaultEffort !== undefined ? { defaultEffort: input.defaultEffort } : {}),
        updatedAt: now,
      })
      .where(eq(workProject.id, existing[0].id))
      .returning();
    return toWorkProjectSummary(updated!);
  }
  const [inserted] = await db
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
    .returning();
  return toWorkProjectSummary(inserted!);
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

export async function listWorkThreadsForOwner(db: Database, ownerUserId: string): Promise<WorkThreadSummary[]> {
  const rows = await db
    .select({
      meta: workThreadMeta,
      name: communityChannel.name,
      lastMessageAt: communityChannel.lastMessageAt,
    })
    .from(workThreadMeta)
    .innerJoin(communityChannel, eq(communityChannel.id, workThreadMeta.channelId))
    .where(eq(workThreadMeta.ownerUserId, ownerUserId))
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
  },
): Promise<WorkThreadRecord | null> {
  const existing = await getWorkThreadForOwner(db, ownerUserId, channelId);
  if (!existing) return null;
  const now = new Date().toISOString();
  const runtimeChanged = patch.runtime !== undefined && patch.runtime !== existing.runtime;
  const stmts = [
    db
      .update(workThreadMeta)
      .set({
        ...(patch.runtime !== undefined ? { runtime: patch.runtime } : {}),
        ...(patch.model !== undefined ? { model: patch.model } : {}),
        ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
        // Switching runtime invalidates the previous backend's native session id.
        ...(runtimeChanged ? { externalSessionId: null } : {}),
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

export async function startWorkTurn(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    turnId: string;
    runtime?: string;
    model?: string | null;
    effort?: string | null;
    autoTitle?: string;
  },
): Promise<WorkThreadRecord | null> {
  const existing = await getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
  if (!existing) return null;
  const now = new Date().toISOString();
  const runtimeChanged = input.runtime !== undefined && input.runtime !== existing.runtime;
  const shouldAutoTitle = !existing.title.trim() && Boolean(input.autoTitle?.trim());
  const stmts = [
    db
      .update(workThreadMeta)
      .set({
        status: "running",
        activeTurnId: input.turnId,
        lastError: null,
        ...(input.runtime !== undefined ? { runtime: input.runtime } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(runtimeChanged ? { externalSessionId: null } : {}),
        updatedAt: now,
      })
      .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.ownerUserId, input.ownerUserId))),
    ...(shouldAutoTitle
      ? [
          db
            .update(communityChannel)
            .set({ name: input.autoTitle!.trim() })
            .where(
              and(
                eq(communityChannel.id, input.channelId),
                eq(communityChannel.type, "work_thread"),
              ),
            ),
        ]
      : []),
  ];
  await db.batch(stmts as never);
  return getWorkThreadForOwner(db, input.ownerUserId, input.channelId);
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
  },
): Promise<WorkThreadRecord | null> {
  const existing = await getWorkThreadByChannelId(db, input.channelId);
  if (!existing || existing.machineId !== input.machineId) return null;
  const now = new Date().toISOString();
  const stmts = [
    db
      .update(workThreadMeta)
      .set({
        ...(input.externalSessionId !== undefined ? { externalSessionId: input.externalSessionId } : {}),
        ...(input.resolvedModel !== undefined ? { model: input.resolvedModel } : {}),
        ...(input.resolvedEffort !== undefined ? { effort: input.resolvedEffort } : {}),
        ...(input.gitBranch !== undefined ? { gitBranch: input.gitBranch } : {}),
        updatedAt: now,
      })
      .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.machineId, input.machineId))),
    ...(existing.projectId && input.gitBranch !== undefined
      ? [
          db
            .update(workProject)
            .set({ gitBranch: input.gitBranch, updatedAt: now })
            .where(eq(workProject.id, existing.projectId)),
        ]
      : []),
  ];
  await db.batch(stmts as never);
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
    error?: string;
  },
): Promise<CompleteWorkTurnResult | null> {
  const existing = await getWorkThreadByChannelId(db, input.channelId);
  if (!existing || existing.machineId !== input.machineId) return null;

  const clientNonce = `${WORK_TURN_NONCE_PREFIX}${input.turnId}`;
  const prior = await getMessageByAuthorAndNonce(db, existing.ownerUserId, clientNonce);
  if (prior) {
    return { isDuplicate: true, messageId: prior.id, seq: prior.seq, thread: existing };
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
    blocks: input.blocks,
  });

  const metaUpdate = db
    .update(workThreadMeta)
    .set({
      ...(input.externalSessionId !== undefined ? { externalSessionId: input.externalSessionId } : {}),
      ...(input.resolvedModel !== undefined ? { model: input.resolvedModel } : {}),
      ...(input.resolvedEffort !== undefined ? { effort: input.resolvedEffort } : {}),
      ...(input.gitBranch !== undefined ? { gitBranch: input.gitBranch } : {}),
      // Only clear running status when this turn is still the active turn.
      status: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${input.status === "failed" ? "failed" : "idle"} ELSE ${workThreadMeta.status} END`,
      activeTurnId: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN NULL ELSE ${workThreadMeta.activeTurnId} END`,
      lastError: sql`CASE WHEN ${workThreadMeta.activeTurnId} = ${input.turnId} THEN ${clampedError} ELSE ${workThreadMeta.lastError} END`,
      updatedAt: now,
    })
    .where(and(eq(workThreadMeta.channelId, input.channelId), eq(workThreadMeta.machineId, input.machineId)));

  const projectUpdate = existing.projectId && input.gitBranch !== undefined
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
  input: { channelId: string; ownerUserId: string; turnId: string; error: string },
): Promise<WorkThreadRecord | null> {
  const now = new Date().toISOString();
  const clamped = truncateUtf8(input.error, WORK_ERROR_MAX_LENGTH);
  await db
    .update(workThreadMeta)
    .set({
      status: "failed",
      activeTurnId: null,
      lastError: clamped,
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

export async function interruptRunningWorkThreadsForMachine(
  db: Database,
  machineId: string,
  reason: string,
): Promise<Array<{ channelId: string; ownerUserId: string; activeTurnId: string | null }>> {
  const now = new Date().toISOString();
  const clamped = truncateUtf8(reason, WORK_ERROR_MAX_LENGTH);
  const running = await db
    .select({
      channelId: workThreadMeta.channelId,
      ownerUserId: workThreadMeta.ownerUserId,
      activeTurnId: workThreadMeta.activeTurnId,
    })
    .from(workThreadMeta)
    .where(and(eq(workThreadMeta.machineId, machineId), sql`${workThreadMeta.status} = 'running'`));
  if (running.length === 0) return [];
  await db
    .update(workThreadMeta)
    .set({
      status: "failed",
      activeTurnId: null,
      lastError: clamped,
      updatedAt: now,
    })
    .where(and(eq(workThreadMeta.machineId, machineId), sql`${workThreadMeta.status} = 'running'`));
  return running;
}

export async function listWorkThreadAttachmentCheck(
  db: Database,
  channelId: string,
  ownerUserId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: communityChannel.id })
    .from(communityChannel)
    .where(
      and(
        eq(communityChannel.id, channelId),
        eq(communityChannel.type, "work_thread"),
        eq(communityChannel.creatorId, ownerUserId),
        isNull(communityChannel.serverId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
