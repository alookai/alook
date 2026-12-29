import { z } from "zod";
import { DAILY_TOKEN_USAGE_WINDOW_DAYS } from "./provider-telemetry";

export const TURN_END_REASONS = [
  "completed",
  "completed_no_usage",
  "usage_unavailable",
  "errored",
  "interrupted",
  "stall_timeout",
  "admission_timeout",
  "abnormal_exit",
  "lifecycle_reset",
  "day_split",
] as const;

export type TurnEndReason = (typeof TURN_END_REASONS)[number];

export const TurnEndReasonSchema = z.enum(TURN_END_REASONS);

export type DailyTurnEndReasonCounts = Partial<Record<TurnEndReason, number>>;

const turnEndCountSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const DailyTurnEndReasonsSchema = z
  .partialRecord(TurnEndReasonSchema, turnEndCountSchema)
  .refine((record) => Object.keys(record).length > 0, {
    error: "daily turn end reasons must contain at least one entry",
  });

export const DailyTurnEndSummarySchema = z
  .object({
    botId: z.string().min(1).max(128),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reasons: DailyTurnEndReasonsSchema,
  })
  .strict();

export type DailyTurnEndSummary = z.infer<typeof DailyTurnEndSummarySchema>;

export const DailyTurnEndSummaryListSchema = z
  .array(DailyTurnEndSummarySchema)
  .max(DAILY_TOKEN_USAGE_WINDOW_DAYS);

export function canonicalizeDailyTurnEndReasons(
  reasons: DailyTurnEndReasonCounts,
): DailyTurnEndReasonCounts {
  const ordered: DailyTurnEndReasonCounts = {};
  for (const key of Object.keys(reasons).sort() as TurnEndReason[]) {
    const count = reasons[key];
    if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) {
      ordered[key] = count;
    }
  }
  return ordered;
}

export function mergeDailyTurnEndReasons(
  existing: DailyTurnEndReasonCounts | null | undefined,
  incoming: DailyTurnEndReasonCounts | null | undefined,
): DailyTurnEndReasonCounts {
  const merged: DailyTurnEndReasonCounts = {};
  const keys = new Set<TurnEndReason>([
    ...((existing ? Object.keys(existing) : []) as TurnEndReason[]),
    ...((incoming ? Object.keys(incoming) : []) as TurnEndReason[]),
  ]);
  for (const key of [...keys].sort()) {
    const prev = existing?.[key];
    const next = incoming?.[key];
    const validPrev = typeof prev === "number" && Number.isSafeInteger(prev) && prev > 0 ? prev : 0;
    const validNext = typeof next === "number" && Number.isSafeInteger(next) && next > 0 ? next : 0;
    const maxVal = Math.max(validPrev, validNext);
    if (maxVal > 0) merged[key] = maxVal;
  }
  return merged;
}
