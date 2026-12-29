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

export function isTurnEndReason(value: unknown): value is TurnEndReason {
  return typeof value === "string"
    && (TURN_END_REASONS as readonly string[]).includes(value);
}
