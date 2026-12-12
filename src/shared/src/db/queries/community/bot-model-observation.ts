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

export async function recordBotModelObservation(
  db: Database,
  ownerUserId: string,
  machineId: string,
  report: AgentModelReport,
): Promise<boolean> {
  const observedAt = new Date(report.observedAt).toISOString();
  const unverifiedGrok = report.backendId === "grok" && report.source === "session" && !report.afterSetup;
  const rows = await db.update(communityBotBinding)
    .set({ modelObservation: { ...report, observedAt, machineId } })
    .where(and(
      eq(communityBotBinding.userId, report.agentId),
      eq(communityBotBinding.machineId, machineId),
      eq(communityBotBinding.runtime, report.backendId),
      eq(communityBotBinding.runtimeConfigRevision, report.runtimeConfigRevision),
      unverifiedGrok ? and(isNull(communityBotBinding.modelName), isNull(communityBotBinding.reasoningEffort)) : undefined,
      eq(communityBotBinding.isActive, true),
      exists(db.select({ id: user.id }).from(user).where(and(
        eq(user.id, report.agentId), eq(user.ownerUserId, ownerUserId), eq(user.isBot, true), isNull(user.deletedAt),
      ))),
      or(isNull(communityBotBinding.modelObservation),
        sql`json_extract(${communityBotBinding.modelObservation}, '$.runtimeConfigRevision') IS NOT ${report.runtimeConfigRevision}`,
        sql`json_extract(${communityBotBinding.modelObservation}, '$.observedAt') < ${observedAt}`),
    ))
    .returning({ id: communityBotBinding.userId });
  return rows.length > 0;
}
