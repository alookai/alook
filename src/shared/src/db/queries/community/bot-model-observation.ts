import { and, eq, exists, isNull, or, sql } from "drizzle-orm";
import type { AgentModelReport } from "../../../models/model-observation";
import type { Database } from "../..";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";

export function modelObservationAfterConfigChange(desired: { runtime: string; modelName: string | null }) {
  return sql`CASE
    WHEN ${communityBotBinding.runtime} <> ${desired.runtime} OR ${communityBotBinding.modelName} IS NOT ${desired.modelName}
      OR (${communityBotBinding.runtime} = 'grok'
        AND (${communityBotBinding.modelName} IS NOT NULL OR ${communityBotBinding.reasoningEffort} IS NOT NULL)
        AND json_extract(${communityBotBinding.modelObservation}, '$.source') = 'session'
        AND json_extract(${communityBotBinding.modelObservation}, '$.afterSetup') IS NOT 1
        AND json_extract(${communityBotBinding.modelObservation}, '$.validThroughRevision') IS NULL)
      THEN json_object('pending', json('true'))
    WHEN coalesce(json_extract(${communityBotBinding.modelObservation}, '$.validThroughRevision'),
      json_extract(${communityBotBinding.modelObservation}, '$.runtimeConfigRevision')) = ${communityBotBinding.runtimeConfigRevision}
      THEN json_set(${communityBotBinding.modelObservation}, '$.validThroughRevision', ${communityBotBinding.runtimeConfigRevision} + 1)
    ELSE ${communityBotBinding.modelObservation} END`;
}

type ModelObservationWriteOutcome = "written" | "unchanged" | "rejected";

function matchesObservationSemantics(
  existing: Record<string, unknown> | null,
  machineId: string,
  report: AgentModelReport,
): boolean {
  if (!existing || typeof existing !== "object") return false;
  return existing.runtimeConfigRevision === report.runtimeConfigRevision
    && existing.machineId === machineId
    && existing.backendId === report.backendId
    && existing.model === report.model
    && (existing.source ?? null) === (report.source ?? null)
    && (existing.provider ?? null) === (report.provider ?? null)
    && Boolean(existing.afterSetup) === Boolean(report.afterSetup);
}

export async function recordBotModelObservation(
  db: Database,
  ownerUserId: string,
  machineId: string,
  report: AgentModelReport,
): Promise<ModelObservationWriteOutcome> {
  const observedAt = new Date(report.observedAt).toISOString();
  const obsCol = communityBotBinding.modelObservation;
  const unverifiedGrok = report.backendId === "grok" && (report.source ?? null) === "session" && !report.afterSetup;
  const activeBindingGuard = and(
    eq(communityBotBinding.userId, report.agentId),
    eq(communityBotBinding.machineId, machineId),
    eq(communityBotBinding.runtime, report.backendId),
    eq(communityBotBinding.runtimeConfigRevision, report.runtimeConfigRevision),
    unverifiedGrok
      ? and(isNull(communityBotBinding.modelName), isNull(communityBotBinding.reasoningEffort))
      : undefined,
    eq(communityBotBinding.isActive, true),
    exists(db.select({ id: user.id }).from(user).where(and(
      eq(user.id, report.agentId),
      sql`+${user.ownerUserId} = ${ownerUserId}`,
      sql`+${user.isBot} = 1`,
      isNull(user.deletedAt),
    ))),
  );
  const current = await db.select({ modelObservation: obsCol })
    .from(communityBotBinding)
    .where(activeBindingGuard)
    .limit(1);
  if (current.length === 0) return "rejected";
  const existing = current[0]!.modelObservation as Record<string, unknown> | null;
  if (matchesObservationSemantics(existing, machineId, report)) return "unchanged";
  if (
    existing
    && typeof existing === "object"
    && existing.runtimeConfigRevision === report.runtimeConfigRevision
    && typeof existing.observedAt === "string"
    && existing.observedAt >= observedAt
  ) {
    return "rejected";
  }
  const rows = await db.update(communityBotBinding)
    .set({ modelObservation: { ...report, observedAt, machineId } })
    .where(and(
      activeBindingGuard,
      or(
        isNull(obsCol),
        sql`json_extract(${obsCol}, '$.runtimeConfigRevision') IS NOT ${report.runtimeConfigRevision}`,
        sql`json_extract(${obsCol}, '$.observedAt') < ${observedAt}`,
      ),
    ))
    .returning({ id: communityBotBinding.userId });
  return rows.length > 0 ? "written" : "rejected";
}
