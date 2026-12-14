import { z } from "zod";

export const WorkSessionUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  contextTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().positive().optional(),
  contextPercent: z.number().min(0).max(100).optional(),
});
export type WorkSessionUsage = z.infer<typeof WorkSessionUsageSchema>;

export const WorkTurnTerminalStatusSchema = z.enum(["completed", "interrupted", "failed"]);
export type WorkTurnTerminalStatus = z.infer<typeof WorkTurnTerminalStatusSchema>;

export const WorkToolCategorySchema = z.enum(["edit", "command", "read", "search", "other"]);
export type WorkToolCategory = z.infer<typeof WorkToolCategorySchema>;

export const WorkToolStatusSchema = z.enum(["running", "completed", "error"]);
export type WorkToolStatus = z.infer<typeof WorkToolStatusSchema>;

export const WorkToolDiffSchema = z.object({
  added: z.number().int().nonnegative().optional(),
  removed: z.number().int().nonnegative().optional(),
  preview: z.string().optional(),
});
export type WorkToolDiff = z.infer<typeof WorkToolDiffSchema>;

export const WorkReasoningBlockSchema = z.object({
  kind: z.literal("reasoning"),
  text: z.string(),
});
export type WorkReasoningBlock = z.infer<typeof WorkReasoningBlockSchema>;

export const WorkTextBlockSchema = z.object({
  kind: z.literal("text"),
  text: z.string(),
});
export type WorkTextBlock = z.infer<typeof WorkTextBlockSchema>;

export const WorkToolCallBlockSchema = z.object({
  kind: z.literal("tool_call"),
  callId: z.string().min(1).max(128),
  name: z.string().min(1).max(128),
  category: WorkToolCategorySchema,
  target: z.string().optional(),
  diff: WorkToolDiffSchema.optional(),
  outputPreview: z.string().optional(),
  status: WorkToolStatusSchema,
  durationMs: z.number().int().nonnegative().optional(),
});
export type WorkToolCallBlock = z.infer<typeof WorkToolCallBlockSchema>;

export const WorkTurnBlockSchema = z.discriminatedUnion("kind", [
  WorkReasoningBlockSchema,
  WorkTextBlockSchema,
  WorkToolCallBlockSchema,
]);
export type WorkTurnBlock = z.infer<typeof WorkTurnBlockSchema>;

export const WorkTurnEmbedSchema = z.object({
  kind: z.literal("work_turn"),
  turnId: z.string().min(1),
  runtime: z.string().min(1),
  model: z.string().nullable().optional(),
  effort: z.string().nullable().optional(),
  status: WorkTurnTerminalStatusSchema,
  error: z.string().nullable().optional(),
  usage: WorkSessionUsageSchema.optional(),
  durationMs: z.number().int().min(0).max(86_400_000).optional(),
  blocks: z.array(WorkTurnBlockSchema),
});
export type WorkTurnEmbed = z.infer<typeof WorkTurnEmbedSchema>;

export function hasWorkTurnEmbed(embeds: readonly unknown[] | undefined): boolean {
  return Boolean(
    embeds?.some(
      (entry) =>
        typeof entry === "object"
        && entry !== null
        && (entry as { kind?: unknown }).kind === "work_turn",
    ),
  );
}
