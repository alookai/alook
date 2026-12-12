import { z } from "zod";

const identity = z.string().min(1).max(256).regex(/^[^\s\u0000-\u001f\u007f]+$/);

export const AgentModelReportSchema = z.object({
  agentId: z.string().min(1),
  backendId: z.string().min(1).max(100),
  runtimeConfigRevision: z.number().int().nonnegative(),
  sessionInstanceId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(256).optional(),
  launchId: z.string().min(1).max(128).optional(),
  model: identity,
  provider: identity.optional(),
  source: z.enum(["response", "session"]),
  afterSetup: z.literal(true).optional(),
  responseId: identity.optional(),
  observedAt: z.iso.datetime({ offset: true }),
});

export type AgentModelReport = z.infer<typeof AgentModelReportSchema>;
export type StoredModelObservation = AgentModelReport & { machineId: string; validThroughRevision?: number };
export type ModelConfirmation = StoredModelObservation | { pending: true };

export function currentModelObservation(
  bot: { id: string; machineId: string; runtime: string; runtimeConfigRevision: number; modelName: string | null; reasoningEffort?: string | null },
  report?: ModelConfirmation | null,
): StoredModelObservation | undefined {
  if (!report || "pending" in report || report.agentId !== bot.id || report.machineId !== bot.machineId
    || report.backendId !== bot.runtime || (report.validThroughRevision ?? report.runtimeConfigRevision) !== bot.runtimeConfigRevision) return;
  if (report.backendId === "grok" && report.source === "session" && !report.afterSetup
    && (bot.modelName || (bot.reasoningEffort && report.validThroughRevision === undefined))) return;
  return report;
}
