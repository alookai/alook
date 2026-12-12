import { and, desc, eq, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { workProject, type WorkProjectRow } from "../../work-threads-schema";
import type { WorkProjectSummary } from "../../../community/work-threads";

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
